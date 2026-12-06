import type { A1 } from '@prism/shared'
import { ApiError } from '../../lib/errors'
import { uuidv7 } from '../../lib/ids'
import { locateQuote } from '../../ai/validate'
import type { SqlExecutor } from '../../store/schema'
import { assertRevision, eventNode, eventPatch, type CommandContext, type CommandResult } from '../b1/core/command'
import { appendMatterEvent } from '../b1/core/events'
import { projectClues, projectKnown, projectKnownNotes, projectPendingChanges, projectReasons } from '../b1/core/projection'
import { carryMaterialRechecks } from '../b4/material-check'
import { saveAnswerSlot } from './checklist'
import { CURRENT_TOPIC } from '../b1/core/topic-revision'

// Historical references need a separate grant before their text may enter a model request.
export function currentReasons(sql: SqlExecutor, matterId: string) {
  return sql.exec(`SELECT node_id AS id, text, revision, NULL AS node_revision, node_id FROM strata_node
    WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND visibility='visible' AND status<>'irrelevant' AND said='reason' AND reference_id IS NULL
    AND NOT EXISTS(SELECT 1 FROM lab_reason l WHERE l.node_id=strata_node.node_id AND l.status='active')
    UNION ALL SELECT r.reason_id AS id,r.text,r.revision,n.revision AS node_revision,r.node_id FROM lab_reason r LEFT JOIN strata_node n ON r.node_id=n.node_id
    WHERE r.matter_id=? AND r.topic_revision=${CURRENT_TOPIC} AND r.status='active' AND r.reference_id IS NULL AND r.origin<>'reference'
      AND (r.node_id IS NULL OR (n.reference_id IS NULL AND n.visibility='visible' AND n.status<>'irrelevant'))
    ORDER BY id`, matterId, matterId).toArray()
}

export function proposeChange(sql: SqlExecutor, matterId: string, taskId: string, sourceId: string,
  sourceText: string, change: A1['pending_change']) {
  const range = locateQuote(sourceText, change.quote)
  const newReason = locateQuote(sourceText, change.to_text)
  if (!range || !newReason) return
  const toText = sourceText.slice(newReason.start, newReason.end)
  if ([...toText].length > 1000) return
  const reason = currentReasons(sql, matterId).find(row => row.id === change.from_reason_id)
  if (!reason) return
  const labReason = sql.exec("SELECT reason_id,node_id FROM lab_reason WHERE matter_id=? AND reason_id=? AND status='active'",
    matterId, reason.id).toArray()[0]
  const now = Date.now()
  sql.exec(`INSERT INTO pending_change(change_id,matter_id,from_node_id,from_reason_id,from_text,to_text,quote,
    source_message_id,status,task_id,created_at) VALUES(?,?,?,?,?,?,?,?,'pending',?,?)`,
    uuidv7(now), matterId, labReason ? labReason.node_id : reason.id, labReason?.reason_id ?? null,
    reason.text, toText, sourceText.slice(range.start, range.end), sourceId, taskId, now)
  appendMatterEvent(sql, matterId, 'patch', { set: { pendingChanges: projectPendingChanges(sql, matterId) } })
  return true
}

export function resolvePendingChange(context: CommandContext): CommandResult {
  const { sql, command, now, expectedRevision } = context
  const matterId = context.matterId!
  const card = sql.exec(`SELECT * FROM pending_change WHERE matter_id=? AND change_id=? AND topic_revision=${CURRENT_TOPIC}`, matterId, command.id).toArray()[0]
  if (!card) throw new ApiError(404, 'NOT_FOUND', '待确认卡不存在。')
  assertRevision(Number(card.revision), expectedRevision, '待确认卡')
  if (card.status !== 'pending') throw new ApiError(422, 'RULE_VIOLATION', '这张卡已经处理。', { reason: 'already_resolved' })

  const confirm = command.decision === 'confirm'
  let nodeId: string | null = null
  if (confirm) {
    // Re-read the live source. Another card may have replaced it since this one was proposed.
    const source = currentReasons(sql, matterId).find(row => card.from_reason_id
      ? row.id===card.from_reason_id : row.id===card.from_node_id || row.node_id===card.from_node_id)
    if (!source || source.text !== card.from_text) throw new ApiError(422, 'RULE_VIOLATION', '原理由已变更，请保留当前理由。')
    const linked = card.from_reason_id
      ? sql.exec("SELECT * FROM lab_reason WHERE reason_id=? AND matter_id=? AND status='active'", card.from_reason_id, matterId).toArray()
      : sql.exec("SELECT * FROM lab_reason WHERE node_id=? AND matter_id=? AND status='active'", card.from_node_id, matterId).toArray()
    // Dialogue reasons can be rewritten before a board node exists.
    const previousNode = source.node_id ? String(source.node_id) : null
    if (previousNode || !linked.some(reason => reason.source_message_id)) {
      nodeId = uuidv7(now)
      sql.exec(`INSERT INTO strata_node(node_id,matter_id,kind,layer,depth,origin,said,text,quote,status,is_explicit,
        source_message_id,created_at,updated_at) VALUES(?,?,'cause','claim','surface','user','reason',?,?,'accepted',1,?,?,?)`,
        nodeId, matterId, card.to_text, card.quote, card.source_message_id, now, now)
    }
    if (previousNode && nodeId) {
      carryMaterialRechecks(sql,matterId,previousNode,nodeId,now)
      sql.exec(`UPDATE strata_node SET status='irrelevant',is_picked=0,revision=revision+1,updated_at=?
        WHERE matter_id=? AND node_id=?`, now,matterId,previousNode)
    }
    if (!linked.length) sql.exec(`INSERT INTO lab_reason(reason_id,matter_id,route_id,text,origin,node_id,sort_order,created_at,updated_at,source_message_id,quote)
      VALUES(?,?,NULL,?,'user',?,0,?,?,?,?)`,uuidv7(now),matterId,card.to_text,nodeId,now,now,card.source_message_id,card.quote)
    for (const old of linked) {
      sql.exec("UPDATE lab_reason SET status='irrelevant',removed_at=?,updated_at=?,revision=revision+1 WHERE reason_id=?", now, now, old.reason_id)
      sql.exec(`INSERT INTO lab_reason(reason_id,matter_id,route_id,text,origin,node_id,sort_order,created_at,updated_at,source_message_id,quote)
        VALUES(?,?,NULL,?,'user',?,?,?,?,?,?)`, uuidv7(now), matterId, card.to_text, nodeId, old.sort_order, now, now, card.source_message_id, card.quote)
    }
    saveAnswerSlot(sql, matterId, 'reason', String(card.to_text), String(card.source_message_id), now)
  }
  sql.exec('UPDATE pending_change SET status=?,result_node_id=?,revision=revision+1,resolved_at=? WHERE change_id=?',
    confirm ? 'confirmed' : 'kept', nodeId, now, card.change_id)
  const pendingChanges = projectPendingChanges(sql, matterId)
  const clues = confirm ? projectClues(sql, matterId) : []
  return { userCommit: true, data: {}, revision: Number(card.revision) + 1, events: confirm ? [
    ...(nodeId ? [eventNode(clues.find(node => node.id === nodeId)!)] : []),
    eventPatch({ pendingChanges, clues, reasons: projectReasons(sql, matterId), known: projectKnown(sql, matterId), knownNotes: projectKnownNotes(sql,matterId) }),
  ] : [eventPatch({ pendingChanges })] }
}
