import { LEDGER_ROUTE_LABEL_MAX } from '@prism/shared/domain/ledger'
import { putRoute, syncRouteNodes } from './route-ledger'
import type { A5 } from '@prism/shared'
import { V2LabPlans, V2LabValues, V2LabVariables, scenarioGuides } from '@prism/shared/domain'
import { CALL_POLICY } from '../../ai/config'
import type { RunSpec } from '../../ai/attempt'
import { A5_INSTRUCTIONS, A5_VERSION } from '../../ai/prompts/a5'
import { ApiError } from '../../lib/errors'
import { uuidv7 } from '../../lib/ids'
import type { SqlExecutor } from '../../store/schema'
import { eventMessage, eventNode, eventPatch, type CommandContext, type CommandResult } from '../b1/core/command'
import { appendMatterEvent } from '../b1/core/events'
import { projectClues, projectConditions, projectControls, projectGeneration, projectKnown, projectLabInputs } from '../b1/core/projection'
import { checkConditionCapacity, checkConditionLabel } from './reference-conditions'
import { boardEligible } from '../b2/checklist'

export function assistLab({ sql, userId, requestId, command, now, matterId: scope }: CommandContext): CommandResult {
  const matterId = scope!, id = uuidv7(now), text = String(command.text).trim()
  const place = String(command.place), mode = String(command.mode)
  const limit = mode === 'add' && place === 'board' ? 2000 : 20000
  if ([...text].length > limit || text.includes('\0')) throw new ApiError(400, 'INVALID_ARGUMENT', '消息过长或含空字符。', { field: 'text' })
  sql.exec(`INSERT INTO message(message_id,matter_id,role,kind,text,via,place,assist_mode,created_at,updated_at)
    VALUES(?,?,'user','answer',?,'assistant',?,?,?,?)`, id, matterId, text, place, mode, now, now)
  const events = [eventMessage({ id, role: 'user', kind: 'answer', text, done: true, via: 'assistant', place, assistMode: mode })]
  if (mode === 'ask') {
    const taskId = uuidv7(now), target = uuidv7(now + 1)
    sql.exec(`INSERT INTO gen_task(task_id,user_id,matter_id,call_kind,purpose,target_id,trigger_request_id,status,max_attempts,
      deadline_at,created_at,updated_at) VALUES(?,?,?,'A5','assist_answer',?,?,'pending',?,?,?,?)`,
      taskId,userId,matterId,target,requestId,CALL_POLICY.A5.maxAttempts,now + CALL_POLICY.A5.timeoutMs,now,now)
    sql.exec(`INSERT INTO message(message_id,matter_id,role,kind,text,is_done,via,place,assist_mode,task_id,reply_to_message_id,created_at,updated_at)
      VALUES(?,?,'ai','explain','',0,'assistant',?,'ask',?,?,?,?)`, target,matterId,place,taskId,id,now + 1,now + 1)
    events.push(eventMessage(askMessage(sql, matterId, target)), eventPatch({ generating: true }))
    return { data: { taskId }, userCommit: true, events }
  }
  if (place === 'board') {
    const kind = ({ '可能原因':'cause', '可能没想到':'blind', '可选方向':'route', '可以试做':'trial' } as Record<string,string>)[String(command.kind)] ?? 'cause'
    if (kind==='route') {
      if ([...text].length>LEDGER_ROUTE_LABEL_MAX) throw new ApiError(400,'INVALID_ARGUMENT','路线短名须为 1–16 字。',{field:'text'})
      const route=putRoute(sql,matterId,now,{label:text,quote:text,sourceMessageId:id,status:'accepted',origin:'user'})
      syncRouteNodes(sql,matterId,now)
      const {clues,routeLedger,labEntry}=projectLabInputs(sql,matterId)
      const understanding=Number(sql.exec('SELECT understanding FROM matter_state WHERE matter_id=?',matterId).one().understanding)
      const understandingEnough = boardEligible(sql,matterId,understanding)
      sql.exec('UPDATE matter_state SET is_understanding_enough=? WHERE matter_id=?',Number(understandingEnough),matterId)
      return {data:{id:route},userCommit:true,events:[...events,eventPatch({clues,routeLedger,labEntry,
        understandingEnough,known:projectKnown(sql,matterId)})]}
    }
    const node = uuidv7(now)
    sql.exec(`INSERT INTO strata_node(node_id,matter_id,kind,depth,origin,text,quote,status,is_explicit,source_message_id,created_at,updated_at)
      VALUES(?,?,?,?,'user',?,?,'accepted',1,?,?,?)`, node,matterId,kind,kind === 'blind' ? 'deep' : 'middle',text,text,id,now,now)
    events.push(eventNode(projectClues(sql, matterId, node)[0]))
  } else {
    checkConditionLabel(text,12)
    checkConditionCapacity(sql, matterId)
    if (sql.exec('SELECT 1 FROM lab_condition WHERE matter_id=? AND in_lab=1 AND label=?', matterId,text).toArray().length) {
      throw new ApiError(422, 'RULE_VIOLATION', '已有同名条件。', { reason: 'duplicate_condition_label' })
    }
    sql.exec(`INSERT INTO lab_condition(condition_id,matter_id,label,value_a,value_b,in_lab,origin,sort_order,created_at,updated_at)
      VALUES(?,?,?,'成立','不成立',1,'user',(SELECT COALESCE(MAX(sort_order)+1,0) FROM lab_condition WHERE matter_id=? AND in_lab=1),?,?)`,
      uuidv7(now),matterId,text,matterId,now,now)
    events.push(eventPatch({ conditions: projectConditions(sql, matterId), ...projectControls(sql, matterId) }))
  }
  return { data: {}, userCommit: true, events }
}

export function askSpec(sql: SqlExecutor, matterId: string, target: string, runId: string): RunSpec {
  const source = sql.exec(`SELECT u.message_id,u.text,m.place FROM message m JOIN message u ON m.reply_to_message_id=u.message_id
    WHERE m.matter_id=? AND m.message_id=? AND u.matter_id=m.matter_id`, matterId,target).one()
  const matter = projectLabInputs(sql, matterId, undefined, 'active')
  const guide = scenarioGuides[matter.scenario]
  const variables = V2LabVariables(matter, guide), values = V2LabValues(matter, variables)
  const plans = V2LabPlans(matter, guide, variables, values).map(p => ({ route: p.route, reasons: p.reasons, conditions: p.conditions }))
  const conditions = [...new Map([...matter.conditions, ...Object.values(matter.facts)].map(c => [c.id,c])).values()]
  const nodes = matter.clues.filter(n => n.status !== '不相关' && (source.place === 'board' || n.picked)).slice(0, 12)
  const materials = [...new Map(nodes.flatMap(n => n.materials.filter(m => m.quote).map(m => [m.id,m] as const))).values()].slice(0,6)
  const refs = sql.exec(`SELECT reference_id FROM lab_reason WHERE matter_id=? AND status='active'
    UNION SELECT n.reference_id FROM lab_route r JOIN strata_node n ON n.route_id=r.route_id WHERE r.matter_id=?`, matterId,matterId).toArray()
  const references = [...new Set([...nodes.map(n => n.ref), ...conditions.map(c => c.ref), ...refs.map(r => r.reference_id)]
    .filter((id): id is string => typeof id === 'string'))]
  const question = { tag: 'user_said' as const, id: String(source.message_id), text: String(source.text) }
  const conditionIds = conditions.map(c => c.id).filter(id => /^[A-Za-z0-9_-]{1,64}$/.test(id))
  return { kind: 'A5', runId, ask: { matterId, target }, instructions: A5_INSTRUCTIONS, promptVersion: A5_VERSION,
    task: '回答用户对当前结果的提问。涉及历史判断时提示打开时间机器。',
    manifest: { messages: [question.id], nodes: nodes.map(n => n.id), materials: materials.map(m => m.id), profiles: [], references, conditions: conditionIds },
    blocks: [question, ...materials.map(m => ({tag:'material' as const, id:m.id,text:m.quote!}))], ids: { conditions: conditionIds },
    state: { plans, values, conditions, variables: variables.map(({ id, label, kind, unit, options }) => ({ id, label, kind, unit, options })),
      nodes: nodes.map(n => ({ id:n.id,text:n.text,quote:n.quote })) } }
}

export function askMessage(sql: SqlExecutor, matterId: string, target: string) {
  const row = sql.exec('SELECT text,is_done,place,action FROM message WHERE matter_id=? AND message_id=?',matterId,target).one()
  return { id: target, role: 'ai', kind: 'explain', via: 'assistant', assistMode: 'ask', place: row.place, text: String(row.text),
    done: !!row.is_done, ...(row.action ? { action: row.action } : {}) }
}

export function askDelta(sql: SqlExecutor, matterId: string, target: string, chunk: string, offset: number) {
  const row = sql.exec("SELECT text FROM message WHERE matter_id=? AND message_id=? AND kind='explain' AND is_done=0 AND slot IS NULL",
    matterId, target).toArray()[0]
  if (!row) return
  const existing = String(row.text)
  if (offset + chunk.length <= existing.length) return
  if (offset > existing.length || existing.slice(offset) !== chunk.slice(0, existing.length - offset)) throw Error('fragment_gap')
  const newText = chunk.slice(existing.length - offset)
  sql.exec('UPDATE message SET text = text || ?, updated_at = ? WHERE message_id = ?', newText, Date.now(), target)
  appendMatterEvent(sql, matterId, 'text', { message: target, offset: existing.length, chunk: newText })
}

export function finishAsk(sql: SqlExecutor, matterId: string, target: string, output?: A5) {
  const text = output?.text ?? '当前比较只能说明已填条件下的结果。尚未核实的前提，需要向相关人员确认。'
  const row = sql.exec('SELECT text FROM message WHERE matter_id=? AND message_id=? AND is_done=0',matterId,target).toArray()[0]
  if (row) {
    const existing = String(row.text)
    if (text.startsWith(existing) && text.length > existing.length)
      appendMatterEvent(sql,matterId,'text',{message:target,offset:existing.length,chunk:text.slice(existing.length)})
    sql.exec('UPDATE message SET text=?,is_done=1,action=?,updated_at=? WHERE matter_id=? AND message_id=?',
      text,output?.history_hint ? 'history' : null,Date.now(),matterId,target)
    appendMatterEvent(sql,matterId,'message',{message:askMessage(sql,matterId,target)})
  }
  appendMatterEvent(sql,matterId,'patch',{set:projectGeneration(sql,matterId)})
}
