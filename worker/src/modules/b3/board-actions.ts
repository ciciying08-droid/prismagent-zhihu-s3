import { CURRENT_TOPIC } from '../b1/core/topic-revision'
import { ApiError } from '../../lib/errors'
import type { SqlExecutor } from '../../store/schema'
import { assertRevision, eventPatch, type CommandContext, type CommandResult } from '../b1/core/command'
import { resetMatterEvents } from '../b1/core/events'
import { projectClues, projectConditions, projectControls, projectFacts, projectKnown, projectKnownNotes, projectMatter, projectReasons } from '../b1/core/projection'
import { enqueueJob } from '../b1/lifecycle/jobs'
import { routeCommand } from '../b5/ledger-command'
import { routeById } from '../b5/route-ledger'
import { configuredConditionKey } from '../b5/configuration'
import { updateGeo } from './board-geo'
import { checkLabReady, revokeBoardReference } from './board-reference'

type Row = Record<string, unknown>

function editClue({ sql, command, expectedRevision, now }: CommandContext, matterId: string, node: Row) {
  assertRevision(Number(node.revision), expectedRevision, '线索')
  const text = String(command.text)
  const conditions = sql.exec(`SELECT condition_id,in_lab,label FROM lab_condition
    WHERE matter_id=? AND (condition_id=? OR node_id=?)`, matterId, node.condition_id, node.node_id).toArray()
  const reasons = sql.exec("SELECT 1 FROM lab_reason WHERE matter_id=? AND node_id=? AND status='active' LIMIT 1",
    matterId,node.node_id).toArray().length > 0
  const limit = conditions.length ? 12 : reasons ? 1000 : 2000
  if (!text.trim() || text.includes('\0') || [...text].length > limit) {
    throw new ApiError(400, 'INVALID_ARGUMENT', `线索内容应为 1–${limit} 字，且不能含空字符。`, { field: 'text' })
  }
  const admitted = conditions.filter(c => c.in_lab)
  if (admitted.length > 1 || admitted.length && sql.exec(
    'SELECT 1 FROM lab_condition WHERE matter_id=? AND in_lab=1 AND label=? AND condition_id<>?', matterId, text, admitted[0].condition_id).toArray().length) {
    throw new ApiError(422, 'RULE_VIOLATION', '岔路中已有同名条件。', { reason: 'duplicate_condition_label' })
  }
  sql.exec(`UPDATE strata_node SET original_text=COALESCE(original_text,text),text=?,status='edited',revision=revision+1,updated_at=?
    WHERE matter_id=? AND node_id=?`, text, now, matterId, node.node_id)
  if (reasons) sql.exec("UPDATE lab_reason SET text=?,route_id=NULL,updated_at=?,revision=revision+1 WHERE matter_id=? AND node_id=? AND status='active'",
    text,now,matterId,node.node_id)
  for (const c of conditions) {
    if (c.label !== text) sql.exec('UPDATE lab_condition SET label=?,revision=revision+1,updated_at=? WHERE matter_id=? AND condition_id=?',
      text, now, matterId, c.condition_id)
  }
  if (node.said==='reason') sql.exec(`UPDATE checklist_item SET value_text=?,origin='answer',source_message_id=NULL,
    note_status=NULL,updated_at=? WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND slot='reason' AND status='confirmed' AND value_text=?`,text,now,matterId,node.text)
  return { ...(node.said==='reason' ? {known:projectKnown(sql,matterId),knownNotes:projectKnownNotes(sql,matterId)} : {}),
    ...(conditions.length ? { conditions: projectConditions(sql, matterId), facts: projectFacts(sql, matterId) } : {}),
    ...(reasons ? { reasons: projectReasons(sql,matterId) } : {}) }
}

function removeClue(sql: SqlExecutor, matterId: string, node: Row, kv: DurableObjectStorage['kv'], now: number) {
  // Keep the correction record, but remove the live link so undo cannot bring a rejected clue back.
  sql.exec("UPDATE strata_node SET status='irrelevant',is_picked=0,condition_id=NULL,revision=revision+1,updated_at=? WHERE matter_id=? AND node_id=?",
    now, matterId, node.node_id)
  // A3 can link several nodes to the same condition. Removing one must preserve independently sourced conditions.
  const conditions = sql.exec(`SELECT c.* FROM lab_condition c WHERE c.matter_id=?
    AND (c.node_id=? OR (c.condition_id=? AND c.node_id IS NULL AND c.reference_id IS NULL AND NOT EXISTS(
      SELECT 1 FROM strata_node n WHERE n.matter_id=c.matter_id AND n.condition_id=c.condition_id AND n.status<>'irrelevant'
      AND n.visibility<>'dropped')))`, matterId, node.node_id, node.condition_id).toArray()
  for (const c of conditions) {
    if (c.in_lab) {
      sql.exec('UPDATE lab_condition SET in_lab=0,is_carried=0,revision=revision+1,updated_at=? WHERE matter_id=? AND condition_id=?',
        now, matterId, c.condition_id)
    } else if (c.verified_value === null && !c.source_message_id && !c.detail) {
      // Retain a corrected fact's history, and conditions still used to evaluate existing reasons.
      const deleted = sql.exec(`DELETE FROM lab_condition WHERE matter_id=? AND condition_id=?
        AND NOT EXISTS(SELECT 1 FROM fact_correction WHERE condition_id=lab_condition.condition_id)
        AND NOT EXISTS(SELECT 1 FROM reason_condition WHERE condition_id=lab_condition.condition_id)
        AND NOT EXISTS(SELECT 1 FROM strata_node WHERE condition_id=lab_condition.condition_id AND status='edited' AND original_text IS NULL)
        RETURNING condition_id`, matterId, c.condition_id).toArray()
      if (deleted.length) kv.delete(configuredConditionKey(String(c.condition_id)))
    }
  }
  checkLabReady(sql, matterId)
  const controls = projectControls(sql, matterId)
  if (conditions.length && !controls.labV2) return null
  return { reasons: projectReasons(sql, matterId), conditions: projectConditions(sql, matterId),
    ...controls, facts: projectFacts(sql, matterId),
    labReady: Boolean(sql.exec('SELECT lab_ready FROM matter_state WHERE matter_id=?', matterId).one().lab_ready) }
}

/** Called after schema/owner validation, in the same transaction as request deduplication and watch events. */
export function boardAction(context: CommandContext, kv: DurableObjectStorage['kv']): CommandResult {
  const { command, sql, now } = context
  const matterId = context.matterId!
  if (command.type !== 'clue') return updateGeo(context)
  const node = sql.exec("SELECT * FROM strata_node WHERE matter_id=? AND node_id=? AND visibility='visible' AND status<>'irrelevant'",
    matterId, command.id).toArray()[0]
  if (!node || node.origin === 'pending') throw new ApiError(404, 'NOT_FOUND', '线索不存在。')
  let changes: Record<string, unknown> | null = {}
  if (command.op === 'remove' && node.reference_id) {
    const ref = String(node.reference_id)
    const original = sql.exec("SELECT authorization_id FROM history_reference WHERE matter_id=? AND reference_id=? AND status='active'", matterId, ref).toArray()[0]
    if (!original) throw new ApiError(404, 'NOT_FOUND', '历史引用不存在。')
    revokeBoardReference(sql, matterId, ref, kv, now)
    enqueueJob(sql, 'revoke_reference', context.userId, { matterId, authorizationId: original.authorization_id }, now)
    sql.exec('UPDATE matter_state SET updated_at=? WHERE matter_id=?', now, matterId)
    const seq = resetMatterEvents(sql, matterId, projectMatter(sql, matterId, 0), now)
    return { data: { seq, id: ref, referenceId: ref }, userCommit: true }
  }
  if (node.route_id && (command.op === 'edit' || command.op === 'remove' || command.op === 'accept')) {
    if (command.op === 'edit') assertRevision(Number(node.revision),context.expectedRevision,'线索')
    const route = routeById(sql,matterId,node.route_id)
    if (command.op === 'accept' && route.status !== 'candidate') return {data:{}}
    return routeCommand({...context,expectedRevision:Number(route.revision),
      command:{type:'route',id:route.route_id,label:command.text,op:command.op === 'edit' ? 'rename' :
        command.op === 'accept' ? 'accept' : route.status === 'candidate' ? 'reject' : 'withdraw'}})
  }
  switch (command.op) {
    case 'pick': {
      const picked = !node.is_picked
      let status = node.status
      if (picked && status === 'candidate') status = 'accepted'
      if (!picked && status === 'accepted' && !node.is_explicit && !node.reference_id) status = 'candidate'
      sql.exec('UPDATE strata_node SET is_picked=?,status=?,revision=revision+1,updated_at=? WHERE matter_id=? AND node_id=?',
        Number(picked), status, now, matterId, node.node_id)
      break
    }
    case 'accept':
      sql.exec(`UPDATE strata_node SET is_explicit=1,status=CASE status WHEN 'candidate' THEN 'accepted' ELSE status END,
        revision=revision+1,updated_at=? WHERE matter_id=? AND node_id=? AND (is_explicit=0 OR status='candidate')`,
        now, matterId, node.node_id)
      break
    case 'edit': changes = editClue(context, matterId, node); break
    case 'remove': changes = removeClue(sql, matterId, node, kv, now); break
    default: throw new ApiError(400, 'INVALID_ARGUMENT', '线索操作无效。')
  }
  sql.exec('UPDATE matter_state SET updated_at=? WHERE matter_id=?', now, matterId)
  if (changes === null) {
    // labV2's removal is represented by a clean snapshot under the frozen patch contract.
    return { data: { seq: resetMatterEvents(sql, matterId, projectMatter(sql, matterId, 0), now) }, userCommit: true }
  }
  return { data: {}, userCommit: true, ...(command.op === 'edit' ? { revision: Number(node.revision) + 1 } : {}),
    events: [eventPatch({ clues: projectClues(sql, matterId), ...changes, updated: now })] }
}
