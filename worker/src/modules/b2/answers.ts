import { CURRENT_TOPIC } from '../b1/core/topic-revision'
import { enqueueQuestion } from '../../ai/matter-runs'
import { ApiError } from '../../lib/errors'
import { uuidv7 } from '../../lib/ids'
import { eventMessage, eventPatch, type CommandContext, type CommandResult } from '../b1/core/command'
import { currentReasons } from './pending-change'
import { FAILED_TURN_TEXT, saveAnswerSlot } from './checklist'
import { projectDialogue, projectKnown, projectKnownNotes, projectMatter } from '../b1/core/projection'
import { resetMatterEvents } from '../b1/core/events'

export function continueChat(context: CommandContext): CommandResult {
  const { sql, userId, now, requestId } = context
  const matterId = context.matterId!
  // 「这一轮没想好」后的重试入口（C5）：对同一条回答重新提问，不插入模板问题。
  const failed = sql.exec(`SELECT m.message_id,m.reply_to_message_id,m.slot FROM message m JOIN gen_task t ON t.task_id=m.task_id
    WHERE m.matter_id=? AND m.topic_revision=${CURRENT_TOPIC} AND m.role='ai' AND m.kind='note' AND m.text<>'' AND m.via IS NULL AND t.purpose='ask_next' AND t.status='failed'
      AND NOT EXISTS(SELECT 1 FROM message n WHERE n.matter_id=m.matter_id AND n.via IS NULL AND n.rowid>m.rowid
        AND NOT (n.kind='note' AND n.text='' AND n.is_done=1))
    ORDER BY m.rowid DESC LIMIT 1`, matterId).toArray()[0]
  if (failed) {
    const reply = failed.reply_to_message_id ? String(failed.reply_to_message_id) : null
    const taskId = enqueueQuestion(sql, matterId, userId, 'ask_next', requestId, now, reply)
    if (failed.slot) sql.exec('UPDATE message SET slot=? WHERE task_id=?', failed.slot, taskId)
    const turns = projectDialogue(sql, matterId).length
    if (!failed.slot && turns >= Number(sql.exec('SELECT turn_allowance FROM matter_state WHERE matter_id=?', matterId).one().turn_allowance)) {
      sql.exec("UPDATE message SET kind='limit' WHERE task_id=?", taskId)
    }
    return { userCommit: true, data: { taskId }, events: [
      { type: 'message', payload: { message: { id: failed.message_id, role: 'ai', kind: 'note', text: FAILED_TURN_TEXT, place: 'chat', done: true } } },
      pendingQuestion(sql, taskId), { type: 'patch', payload: { set: { generating: true } } }] }
  }
  const allowance = Number(sql.exec('SELECT turn_allowance FROM matter_state WHERE matter_id=?', matterId).one().turn_allowance)
  if (projectDialogue(sql, matterId).length < allowance) {
    throw new ApiError(422, 'RULE_VIOLATION', '当前问答尚未到达上限。', { reason: 'turn_limit_not_reached' })
  }
  sql.exec('UPDATE matter_state SET turn_allowance=?,updated_at=? WHERE matter_id=?', allowance + 20, now, matterId)
  const taskId = enqueueQuestion(sql, matterId, userId, 'ask_next', requestId, now)
  return { userCommit: true, data: { taskId }, events: [pendingQuestion(sql, taskId),
    { type: 'patch', payload: { set: { allowance: allowance + 20, generating: true } } }] }
}

export function pendingQuestion(sql: CommandContext['sql'], taskId: string) {
  const row = sql.exec('SELECT message_id,kind,slot FROM message WHERE task_id=?', taskId).one()
  return { type: 'message', payload: { message: { id: row.message_id, role: 'ai', kind: row.kind, ...(row.slot ? { slot: row.slot } : {}), text: '', place: 'chat', done: false } } }
}

export function recordAnswer(context: CommandContext): CommandResult {
  const { sql, command, requestId, now, userId } = context
  const matterId = context.matterId!
  const dialogue = projectDialogue(sql, matterId)
  const state = sql.exec('SELECT turn_allowance,dialogue_topic_revision,topic_basis_revision FROM matter_state WHERE matter_id=?', matterId).one()
  if (state.dialogue_topic_revision !== state.topic_basis_revision) throw new ApiError(422,'RULE_VIOLATION','请先重新梳理新题。')
  if (dialogue.length >= Number(state.turn_allowance)) {
    throw new ApiError(422, 'RULE_VIOLATION', '本轮问答已到上限。', { reason: 'turn_limit' })
  }
  const question = sql.exec(`SELECT m.message_id,m.text,m.slot,m.kind,m.is_done,
    EXISTS (SELECT 1 FROM message a WHERE a.reply_to_message_id=m.message_id AND a.role='user') AS answered
    FROM message m WHERE m.matter_id=? AND m.topic_revision=${CURRENT_TOPIC} AND m.role='ai' AND m.kind IN ('question','complete','limit')
    ORDER BY m.created_at DESC,m.message_id DESC LIMIT 1`, matterId).toArray()[0]
  // Program-targeted questions carry the slot. Inferred model slots only guide repeat detection.
  if (!question || question.kind !== 'question' || !question.is_done || question.answered ||
      question.text !== command.question || (command.slot !== undefined && question.slot !== command.slot)) {
    throw new ApiError(422, 'RULE_VIOLATION', '请回答当前显示的问题。')
  }
  const answerId = uuidv7(now)
  const text = String(command.text), slot = question.slot ? String(question.slot) : null
  const kind = command.skip ? 'skip' : 'answer'
  sql.exec(`INSERT INTO message(message_id,matter_id,role,kind,text,slot,reply_to_message_id,created_at,updated_at)
    VALUES(?,?,'user',?,?,?,?,?,?)`, answerId, matterId, kind, text, slot, question.message_id, now, now)
  // An existing reason stays visible while A1 classifies a possible preference change.
  const deferReason = slot === 'reason' && (projectKnown(sql, matterId).reason !== undefined || currentReasons(sql, matterId).length > 0)
  if (slot && !command.skip && !deferReason) saveAnswerSlot(sql, matterId, slot, text, answerId, now)
  sql.exec("UPDATE matter_state SET loss_note='', is_understanding_enough=0, updated_at=? WHERE matter_id=?", now, matterId)
  const taskId = enqueueQuestion(sql, matterId, userId, 'ask_next', requestId, now, answerId)
  if (dialogue.length + 1 === Number(state.turn_allowance)) {
    sql.exec("UPDATE message SET kind='limit' WHERE task_id=?", taskId)
  }
  return { userCommit: true, data: { taskId }, events: [
    { type: 'message', payload: { message: { id: answerId, role: 'user', kind, text, ...(slot ? { slot } : {}), place: 'chat', done: true } } },
    pendingQuestion(sql, taskId),
    { type: 'patch', payload: { set: { known: projectKnown(sql, matterId), knownNotes: projectKnownNotes(sql, matterId), loss: '', understandingEnough: false, generating: true,
      dialogue: [...dialogue, { question: question.text, answer: text, ...(slot ? { slot } : {}) }] } } },
  ] }
}

export function assistFact(context: CommandContext): CommandResult {
  const { sql, command, userId, requestId, now } = context, matterId = context.matterId!
  const id = uuidv7(now), text = String(command.text)
  if ([...text].length > 20000) throw new ApiError(400, 'INVALID_ARGUMENT', '消息超过 20000 字。', { field: 'text' })
  sql.exec(`INSERT INTO message(message_id,matter_id,role,kind,text,via,place,assist_mode,created_at,updated_at)
    VALUES(?,?,'user','answer',?,'assistant',?,'fact',?,?)`, id, matterId, text, command.place, now, now)
  const taskId = enqueueQuestion(sql, matterId, userId, 'classify_fact', requestId, now, id)
  return { userCommit: true, data: { taskId }, events: [eventMessage({ id, role: 'user', kind: 'answer', text,
    via: 'assistant', place: command.place, assistMode: 'fact', done: true }), eventPatch({ generating: true })] }
}

/** 撤回最近一次回答：原问题重新成为待答问题。消息受 RESTRICT 外键保护，所以不删除，只把回答和后续提问收成不显示的空 note。 */
export function undoAnswer(context: CommandContext): CommandResult {
  const { sql, now } = context, matterId = context.matterId!
  const answer = sql.exec(`SELECT message_id,reply_to_message_id,slot FROM message WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND role='user'
    AND kind IN ('answer','skip') AND via IS NULL ORDER BY created_at DESC,message_id DESC LIMIT 1`, matterId).toArray()[0]
  if (!answer || !answer.reply_to_message_id) {
    throw new ApiError(422, 'RULE_VIOLATION', '还没有可以撤回的回答。', { reason: 'nothing_to_undo' })
  }
  const later = sql.exec(`SELECT 1 AS found FROM message WHERE matter_id=? AND role='user' AND message_id<>? AND (created_at>(SELECT created_at FROM message WHERE message_id=?)
    OR (created_at=(SELECT created_at FROM message WHERE message_id=?) AND message_id>?)) LIMIT 1`, matterId, answer.message_id, answer.message_id, answer.message_id, answer.message_id).toArray()
  if (later.length) throw new ApiError(422, 'RULE_VIOLATION', '只能撤回最近一次回答。', { reason: 'not_latest' })
  // 随这次回答排队的下一题：任务尚未完成的取消，已生成的收起来。
  const followUps = sql.exec(`SELECT message_id,task_id FROM message WHERE matter_id=? AND role='ai' AND kind IN ('question','limit','complete','note')
    AND task_id IN (SELECT task_id FROM gen_task WHERE matter_id=? AND call_kind='A1' AND purpose='ask_next' AND created_at>=
      (SELECT created_at FROM message WHERE message_id=?))`, matterId, matterId, answer.message_id).toArray()
  for (const item of followUps) {
    sql.exec(`UPDATE gen_task SET target_id=NULL,updated_at=? WHERE task_id=? AND status IN ('pending','running','uncertain')`, now, item.task_id)
    sql.exec(`UPDATE message SET kind='note',text='',slot=NULL,why=NULL,options_json=NULL,reflection_text=NULL,is_done=1,updated_at=? WHERE message_id=?`, now, item.message_id)
  }
  // 这次回答写进清单的内容一并撤销。
  sql.exec(`DELETE FROM checklist_item WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND source_message_id=?`, matterId, answer.message_id)
  sql.exec(`UPDATE lab_reason SET status='removed',suggested_route_id=NULL,revision=revision+1,updated_at=?
    WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND source_message_id=? AND status='active'`,now,matterId,answer.message_id)
  const routes = sql.exec(`UPDATE matter_route SET status='withdrawn',is_lean=0,quote='',detail=NULL,
    withdrawn_at=?,revision=revision+1,updated_at=? WHERE matter_id=? AND source_message_id=? AND status<>'withdrawn'
    RETURNING route_id`,now,now,matterId,answer.message_id).toArray()
  for (const {route_id} of routes) sql.exec('DELETE FROM lab_route WHERE route_id=?',route_id)
  sql.exec(`UPDATE lab_condition SET status='withdrawn',in_lab=0,is_carried=0,quote='',detail=NULL,
    revision=revision+1,updated_at=? WHERE matter_id=? AND source_message_id=? AND status<>'withdrawn'`,
    now,matterId,answer.message_id)
  sql.exec(`UPDATE strata_node SET status='irrelevant',is_picked=0,revision=revision+1,updated_at=?
    WHERE matter_id=? AND source_message_id=? AND status<>'irrelevant'`,now,matterId,answer.message_id)
  sql.exec(`UPDATE matter_state SET lab_ready=0 WHERE matter_id=? AND
    (SELECT COUNT(*) FROM lab_route WHERE matter_id=?)<2`,matterId,matterId)
  sql.exec(`UPDATE message SET kind='note',text='',slot=NULL,reply_to_message_id=NULL,updated_at=? WHERE message_id=?`, now, answer.message_id)
  sql.exec("UPDATE matter_state SET loss_note='',understanding_reason='',is_understanding_enough=0,updated_at=? WHERE matter_id=?", now, matterId)
  const snapshot = projectMatter(sql, matterId, 0)
  resetMatterEvents(sql, matterId, snapshot, now)
  return { userCommit: true, data: {}, events: [
    eventPatch({ known: snapshot.known, knownNotes: snapshot.knownNotes, loss: '', understandingReason: '', understandingEnough: false, generating: false, dialogue: snapshot.dialogue }),
  ] }
}
