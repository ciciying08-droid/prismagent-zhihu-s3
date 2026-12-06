import { CURRENT_TOPIC, currentTopicRevision } from '../b1/core/topic-revision'
import type { A1 } from '@prism/shared'
import { locateQuote } from '../../ai/validate'
import { uuidv7 } from '../../lib/ids'
import { nodeTextKey } from '../../lib/text'
import type { SqlExecutor } from '../../store/schema'
import { appendMatterEvent } from '../b1/core/events'
import { projectClues } from '../b1/core/projection'
import { applyCorrection, factPatch } from '../b5/facts'
import { currentReasons, proposeChange } from './pending-change'

export function localConditions(sql: SqlExecutor, matterId: string, conditionId?: string) {
  return sql.exec(`SELECT c.condition_id AS id,c.label,c.value_a,c.value_b,c.current_value,c.verified_value,c.revision
    FROM lab_condition c LEFT JOIN strata_node n ON n.node_id=c.node_id
    WHERE c.matter_id=? AND c.topic_revision=${CURRENT_TOPIC} AND c.status<>'withdrawn' AND c.reference_id IS NULL AND n.reference_id IS NULL ${conditionId ? 'AND c.condition_id=?' : ''}
    ORDER BY c.sort_order,c.condition_id`, matterId, ...(conditionId ? [conditionId] : [])).toArray()
}

function reasonVersions(sql: SqlExecutor, matterId: string): Record<string, string> {
  return Object.fromEntries(currentReasons(sql, matterId).map(r => [String(r.id), [r.revision, r.node_revision].join('/')]))
}

function reasonSlot(sql: SqlExecutor, matterId: string) {
  const row = sql.exec(`SELECT source_message_id,profile_id,status,updated_at FROM checklist_item
    WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND slot='reason'`, matterId).toArray()[0]
  return row ? JSON.stringify(row) : ''
}

// Stored with the task in the command transaction. Only identities and revisions survive retries/eviction.
export function classificationGuard(sql: SqlExecutor, matterId: string) {
  return { topicBasisRevision: currentTopicRevision(sql,matterId), topicRevision: Number(sql.exec('SELECT topic_revision FROM matter_state WHERE matter_id=?', matterId).one().topic_revision),
    conditions: Object.fromEntries(localConditions(sql, matterId).map(c => [String(c.id), Number(c.revision)])),
    routes: Object.fromEntries(sql.exec(`SELECT route_id,revision FROM matter_route WHERE matter_id=? AND topic_revision>=${CURRENT_TOPIC}`,matterId)
      .toArray().map(r=>[String(r.route_id),Number(r.revision)])),
    reasons: reasonVersions(sql, matterId), reasonSlot: reasonSlot(sql, matterId) }
}
export type ClassificationGuard = ReturnType<typeof classificationGuard>

export function canUpdateReason(sql: SqlExecutor, matterId: string, guard?: ClassificationGuard) {
  return guard && guard.reasonSlot === reasonSlot(sql, matterId) &&
    JSON.stringify(guard.reasons) === JSON.stringify(reasonVersions(sql, matterId))
}

function note(sql: SqlExecutor, matterId: string, source: Record<string, unknown>, text: string) {
  const id = uuidv7(), now = Date.now()
  sql.exec(`INSERT INTO message(message_id,matter_id,role,kind,text,via,place,assist_mode,reply_to_message_id,created_at,updated_at)
    VALUES(?,?,'ai','note',?,?,?,?,?,?,?)`, id, matterId, text, source.via, source.place, source.assist_mode, source.message_id, now, now)
  appendMatterEvent(sql, matterId, 'message', { message: { id, role: 'ai', kind: 'note', text, done: true, place: source.place,
    ...(source.via ? { via: source.via, assistMode: source.assist_mode } : {}) } })
}

function supplement(sql: SqlExecutor, matterId: string, source: Record<string, unknown>) {
  const text = String(source.text), now = Date.now(), id = uuidv7(now)
  // The full utterance stays in its message. The node fits the existing 2,000-character column.
  const excerpt = [...text.trim()].slice(0, 2000).join('')
  const key = nodeTextKey(excerpt)
  if (!key) return
  const existing = sql.exec(`SELECT text FROM strata_node WHERE matter_id=? AND origin='user' AND kind='cause'
    AND reference_id IS NULL AND visibility='visible' AND status<>'irrelevant'`, matterId).toArray()
  if (existing.some(row => nodeTextKey(String(row.text)) === key)) return
  sql.exec(`INSERT INTO strata_node(node_id,matter_id,kind,depth,origin,text,quote,status,source_message_id,created_at,updated_at)
    VALUES(?,?,'cause','surface','user',?,?,'accepted',?,?,?)`, id, matterId, excerpt, excerpt, source.message_id, now, now)
  appendMatterEvent(sql, matterId, 'node', { node: projectClues(sql, matterId, id)[0] })
}

export function classifyUtterance(sql: SqlExecutor, matterId: string, taskId: string, source: Record<string, unknown>,
  guard: ClassificationGuard | undefined, output?: Pick<A1, 'utterance_kind' | 'correction' | 'pending_change'>) {
  const sourceId = String(source.message_id), text = String(source.text)
  if (output?.utterance_kind === 'fact_correction') {
    const { condition_id: id, value, quote } = output.correction
    const condition = id && localConditions(sql, matterId, id)[0]
    if (condition && guard?.conditions[id] === condition.revision && (value === 0 || value === 1) && locateQuote(text, quote)) {
      if (condition.verified_value !== value) {
        applyCorrection(sql, matterId, id, condition, value, Date.now(), sourceId)
        const patch = factPatch(sql, matterId)
        appendMatterEvent(sql, matterId, patch.type, patch.payload)
      }
      if (source.via) note(sql, matterId, source, '已记录核实的条件。')
      return
    }
  } else if (output?.utterance_kind === 'preference_change') {
    const id = output.pending_change.from_reason_id
    if (guard?.reasons[id] && guard.reasons[id] === reasonVersions(sql, matterId)[id] &&
        guard.reasonSlot === reasonSlot(sql, matterId) && proposeChange(sql, matterId, taskId, sourceId, text, output.pending_change)) {
      note(sql, matterId, source, '你提到了新的理由。要用它替换原来的理由吗？')
      return
    }
  } else if (output?.utterance_kind === 'keep_decision') {
    note(sql, matterId, source, '已记录你维持原决定。')
    return
  }
  supplement(sql, matterId, source)
  if (source.via) note(sql, matterId, source, '已记录为补充线索。')
}
