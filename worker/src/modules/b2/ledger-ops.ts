import type { A1Chat } from '@prism/shared'
import { LEDGER_ROUTE_LABEL_MAX } from '@prism/shared/domain/ledger'
import { locateQuote } from '../../ai/validate'
import type { SqlExecutor } from '../../store/schema'
import { boundedCondition, putCondition, trimLedgerText, validEffects } from '../b5/condition-ledger'
import { projectRouteLedger, putRoute, syncRouteNodes, updateRoute } from '../b5/route-ledger'
import type { ClassificationGuard } from './fact-classification'
import { CURRENT_TOPIC } from '../b1/core/topic-revision'
import { uuidv7 } from '../../lib/ids'
import { saveNote } from './checklist'

type Operation = A1Chat['ledger_ops'][number]

function originalQuote(text: string | undefined, quote: string) {
  if (!text || !quote.trim() || !text.includes(quote)) return ''
  const range = locateQuote(text,quote)
  if (!range) return ''
  const exact = text.slice(range.start,range.end)
  return exact === quote ? exact : ''
}

export function statedLean(messages: Iterable<string>) {
  let preference: string | undefined
  for (const text of messages) {
    for (const clause of text.split(/[，。！？；、,!?;\n]/u)) {
      const match = /^(?:(?:目前|现在)?我|我?(?:目前|现在|暂时))?(?:更|还是)?倾向(?:于)?(.+)$/u.exec(clause.trim())
      if (match) preference = match[1].replace(/[\s「」“”]/gu, '')
    }
  }
  return preference
}

function explicitRoutes(sql: SqlExecutor, matterId: string, messageId: string,
  eligible: readonly { id: string; label: string }[], clause: string) {
  if (!eligible.length) return []
  const source = sql.exec(`SELECT q.options_json FROM message m
    LEFT JOIN message q ON q.message_id=m.reply_to_message_id AND q.topic_revision=m.topic_revision
    WHERE m.matter_id=? AND m.message_id=? AND m.topic_revision=${CURRENT_TOPIC}`, matterId, messageId).toArray()[0]
  const aliases = source?.options_json ? (JSON.parse(String(source.options_json)).routeAliases ?? {}) as Record<string, string> : {}
  const routes = eligible.map(({ id, label }) => ({ id, label: label.replace(/\s+/gu, '') }))
  const phrase = clause.replace(/\s+/gu, '')
  return routes.filter(route => {
    const names = [route.label, ...Object.keys(aliases).filter(key => aliases[key] === route.id)]
    const characters = [...route.label]
    for (let length = 2; length < characters.length; length++) {
      const prefix = characters.slice(0, length).join('')
      if (!routes.some(other => other.id !== route.id && other.label.startsWith(prefix))) names.push(prefix)
    }
    return names.some(name => {
      const label = name.replace(/\s+/gu, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      return new RegExp(`(?:选(?:择)?|支持|倾向)${label}(?:的)?(?:理由|原因|是因为)|(?:理由|原因)(?:是)?(?:我)?(?:选(?:择)?|支持|倾向)${label}(?:$|[，。！；,!.;])`, 'u').test(phrase)
    })
  })
}

function putReasonNode(sql: SqlExecutor, matterId: string, now: number, detail: string, quote: string, sourceMessageId: string) {
  const node = uuidv7(now)
  sql.exec(`INSERT INTO strata_node(node_id,matter_id,kind,layer,depth,origin,said,text,quote,status,source_message_id,created_at,updated_at)
    VALUES(?,?,'cause','claim','surface','user','reason',?,?,'accepted',?,?,?)`,node,matterId,detail,quote,sourceMessageId,now,now)
  return node
}

export function materializeDialogueReasonNodes(sql: SqlExecutor, matterId: string, now: number) {
  const reasons = sql.exec(`SELECT reason_id,text,quote,source_message_id FROM lab_reason WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC}
    AND origin='user' AND status='active' AND node_id IS NULL AND source_message_id IS NOT NULL ORDER BY sort_order`, matterId).toArray()
  return reasons.map(reason => {
    const node = putReasonNode(sql,matterId,now,String(reason.text),String(reason.quote),String(reason.source_message_id))
    sql.exec('UPDATE lab_reason SET node_id=? WHERE reason_id=?',node,reason.reason_id)
    return node
  })
}

function putReason(sql: SqlExecutor, matterId: string, now: number, detail: string, quote: string,
  sourceMessageId: string, routeId?: string, suggestedRouteId?: string) {
  if (!detail || !quote.includes(detail) || [...detail].length > 1000) return false
  if (sql.exec(`SELECT 1 FROM lab_reason WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC}
    AND source_message_id=? AND text=? AND status='active'`,matterId,sourceMessageId,detail).toArray().length) return false
  const hasBoard = sql.exec('SELECT 1 FROM matter_state WHERE matter_id=? AND board_topic_revision=topic_basis_revision',matterId).toArray().length
  const node = hasBoard ? putReasonNode(sql,matterId,now,detail,quote,sourceMessageId) : null
  sql.exec(`INSERT INTO lab_reason(reason_id,matter_id,route_id,suggested_route_id,text,quote,source_message_id,origin,node_id,sort_order,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,'user',?,(SELECT COALESCE(MAX(sort_order)+1,0) FROM lab_reason WHERE matter_id=?),?,?)`,
    uuidv7(now),matterId,routeId ?? null,routeId ? null : suggestedRouteId ?? null,detail,quote,sourceMessageId,node,matterId,now,now)
  return true
}

export function applyLedgerOps(sql: SqlExecutor, matterId: string, taskId: string, ops: Operation[],
  sources: ReadonlyMap<string,string>, utteranceId: string | undefined, guard: ClassificationGuard, now: number) {
  let changed = false
  const admitted = new Set<string>()
  for (const op of ops.slice(0,6)) {
    const routes = projectRouteLedger(sql,matterId).filter(route=>!route.basedOnOldTopic)
    const label = trimLedgerText(op.label,LEDGER_ROUTE_LABEL_MAX)
    const quote = originalQuote(sources.get(op.source_message_id),op.quote)
    const detail = trimLedgerText(op.detail,2000)
    const sourceMessageId = quote ? op.source_message_id : undefined
    if (op.op === 'mark_none' || op.op === 'mark_unsure') {
      if (!op.slot || op.slot === 'topic' || !sourceMessageId || sourceMessageId !== utteranceId) continue
      saveNote(sql,matterId,{slot:op.slot,status:op.op==='mark_none' ? 'none' : 'unsure',value:quote,source_message_id:sourceMessageId},now)
      changed = true
      continue
    }
    if (op.op === 'add_reason') {
      if (!sourceMessageId || sourceMessageId !== utteranceId) continue
      const source = sources.get(sourceMessageId)!
      const routeQuote = originalQuote(source, op.route_quote ?? '').replace(/[。！？；!?;]+$/u, '')
      const eligible = routes.filter(route=>route.status==='accepted')
      const clause = source.split(/[。！？；!?;]/u).find(part=>part.includes(detail) && (!routeQuote || part.includes(routeQuote)))
      const explicit = clause && detail ? explicitRoutes(sql,matterId,sourceMessageId,eligible,clause) : []
      const routeId = explicit.length === 1 ? explicit[0].id : undefined
      const suggestedRouteId = eligible.find(route=>route.id===op.route_id)?.id
      changed = putReason(sql,matterId,now,detail,quote,sourceMessageId,routeId,suggestedRouteId) || changed
      continue
    }
    if (op.op === 'add_route') {
      if (!label || op.route_id) continue
      const existing = routes.find(route=>route.status!=='withdrawn' &&
        (route.label===label || quote && route.quote===quote && route.sourceMessageId===sourceMessageId))
      if (existing && quote && existing.status==='candidate') {
        sql.exec(`UPDATE matter_route SET label=?,detail=COALESCE(?,detail),status='accepted',origin='user',quote=?,
          source_message_id=?,revision=revision+1,updated_at=? WHERE route_id=?`,label,detail || null,quote,sourceMessageId,now,existing.id)
        sql.exec(`UPDATE strata_node SET status='accepted',origin='user',depth='surface',quote=?,source_message_id=?,
          revision=revision+1,updated_at=? WHERE route_id=? AND status='candidate'`,quote,sourceMessageId,now,existing.id)
        admitted.add(existing.id)
        changed = true
      } else if (!existing) {
        const id = putRoute(sql,matterId,now,{label,detail:detail || undefined,quote,sourceMessageId,
          status:quote ? 'accepted' : 'candidate',origin:quote ? 'user' : 'ai'})
        if (quote) admitted.add(id)
        changed = true
      }
      continue
    }
    if (op.op === 'propose_condition') {
      const condition = boundedCondition(op.condition.label,op.condition.values)
      if (!condition) continue
      const available = new Set(routes.filter(r=>r.status!=='withdrawn').map(r=>r.id))
      const effects = validEffects(op.condition.effects,available)
      if (available.size && !effects.length) continue
      // The quote grounds the proposal. Admission still requires the user's choice.
      putCondition(sql,matterId,now,{...condition,detail:detail || quote,status:'candidate',
        origin:'ai',effects,quote,sourceMessageId})
      changed = true
      continue
    }
    const route = routes.find(r=>r.id===op.route_id)
    if (!route || route.status!=='accepted' || !quote || sourceMessageId!==utteranceId || guard.routes?.[route.id]!==route.revision) continue
    const action = op.op === 'rename_route' ? 'rename' : op.op === 'set_lean' ? 'lean' : 'withdraw'
    if (action==='rename' && !label) continue
    updateRoute({sql,matterId,scopeId:matterId,userId:'',requestId:taskId,now,expectedRevision:route.revision,
      command:{type:'route',op:action,id:route.id,label,detail:detail || undefined}})
    changed = true
  }
  const currentLean = statedLean([sources.get(utteranceId ?? '') ?? ''])
  const preference = currentLean ?? (admitted.size ? statedLean(sources.values()) : undefined)
  if (preference) {
    const accepted = projectRouteLedger(sql, matterId).filter(route =>
      route.status === 'accepted' && route.origin !== 'reference' && !route.basedOnOldTopic)
    const matches = accepted.filter(route => [route.label, route.quote ?? ''].some(name =>
      name.replace(/[\s「」“”]/gu, '') === preference || statedLean([name]) === preference))
    const [route] = matches
    // 明确的倾向可以早于路线编号；只补记仍缺失的倾向，且需要唯一匹配已认可的路线。
    if (matches.length === 1 && (currentLean || admitted.has(route.id)) && !accepted.some(route => route.lean)) {
      updateRoute({sql,matterId,scopeId:matterId,userId:'',requestId:taskId,now,expectedRevision:route.revision,
        command:{type:'route',op:'lean',id:route.id}})
      changed = true
    }
  }
  if (changed && sql.exec(`SELECT 1 FROM gen_task WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND chain_id IS NOT NULL LIMIT 1`,matterId).toArray().length) {
    syncRouteNodes(sql,matterId,now)
  }
  return changed
}
