import { ApiError } from '../../lib/errors'
import { uuidv7 } from '../../lib/ids'
import type { SqlExecutor } from '../../store/schema'
import { assertRevision, eventPatch, type CommandContext, type CommandResult } from '../b1/core/command'
import { projectClues, projectConditions, projectControls, projectCorrections, projectFacts } from '../b1/core/projection'

function conditionRow(sql: SqlExecutor, matterId: string, id: unknown, revision: number | undefined) {
  const row = sql.exec('SELECT * FROM lab_condition WHERE matter_id=? AND condition_id=?', matterId, id).toArray()[0]
  if (!row) throw new ApiError(404, 'NOT_FOUND', '条件不存在。')
  assertRevision(Number(row.revision), revision, '条件')
  return row
}

function writeFact(sql: SqlExecutor, matterId: string, conditionId: unknown, verified: unknown, current: unknown, now: number) {
  sql.exec(`UPDATE lab_condition SET verified_value=?,current_value=?,revision=revision+1,updated_at=?
    WHERE matter_id=? AND condition_id=?`, verified, current, now, matterId, conditionId)
}

export function factPatch(sql: SqlExecutor, matterId: string) {
  return eventPatch({
    facts: projectFacts(sql, matterId), conditions: projectConditions(sql, matterId), ...projectControls(sql, matterId),
    clues: projectClues(sql, matterId), ...projectCorrections(sql, matterId),
  })
}

export function correctFact(context: CommandContext): CommandResult {
  const { sql, command, now, expectedRevision } = context, matterId = context.matterId!
  const condition = conditionRow(sql, matterId, command.condition, expectedRevision)
  if (condition.verified_value === command.value) throw new ApiError(422, 'RULE_VIOLATION', '已经核实为该值。', { reason: 'same_value' })
  applyCorrection(sql, matterId, String(command.condition), condition, Number(command.value), now)
  return { data: {}, revision: Number(condition.revision) + 1, userCommit: true, events: [factPatch(sql, matterId)] }
}

export function applyCorrection(sql: SqlExecutor, matterId: string, conditionId: string, condition: Record<string, unknown>,
  value: number, now: number, sourceMessageId?: string) {
  // Match the public clue ordering used by the board and the offline correction editor.
  const node = sql.exec(`SELECT node_id,status FROM strata_node WHERE matter_id=? AND condition_id=? AND visibility='visible'
    ORDER BY created_at,ordinal,node_id LIMIT 1`, matterId, conditionId).toArray()[0]
  sql.exec(`INSERT INTO fact_correction(correction_id,matter_id,condition_id,previous_verified,previous_current,new_value,
    node_id,previous_node_status,via,source_message_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    uuidv7(now), matterId, conditionId, condition.verified_value, condition.current_value, value,
    node?.node_id ?? null, node?.status ?? null, sourceMessageId ? 'assistant' : 'direct', sourceMessageId ?? null, now)
  writeFact(sql, matterId, conditionId, value, value, now)
  if (node) sql.exec("UPDATE strata_node SET status='edited',revision=revision+1,updated_at=? WHERE node_id=?", now, node.node_id)
}

export function undoFact(context: CommandContext): CommandResult {
  const { sql, command, now, expectedRevision } = context, matterId = context.matterId!
  const edit = sql.exec('SELECT * FROM fact_correction WHERE matter_id=? AND correction_id=?', matterId, command.id).toArray()[0]
  if (!edit) throw new ApiError(404, 'NOT_FOUND', '更正记录不存在。')
  const condition = conditionRow(sql, matterId, edit.condition_id, expectedRevision)
  if ([edit.new_value, edit.previous_verified, edit.previous_current].includes(-1)) {
    throw new ApiError(422, 'RULE_VIOLATION', '原选项已移除。', { reason: 'undo_unavailable' })
  }
  const latest = sql.exec(`SELECT correction_id FROM fact_correction WHERE matter_id=? AND condition_id=? AND undone_at IS NULL
    ORDER BY created_at DESC,rowid DESC LIMIT 1`, matterId, edit.condition_id).toArray()[0]
  if (latest?.correction_id !== edit.correction_id) throw new ApiError(422, 'RULE_VIOLATION', '只能撤销该条件最近一次更正。', { reason: 'undo_not_latest' })
  sql.exec('UPDATE fact_correction SET undone_at=? WHERE correction_id=?', now, edit.correction_id)
  writeFact(sql, matterId, edit.condition_id, edit.previous_verified, edit.previous_current, now)
  if (edit.node_id && edit.previous_node_status) sql.exec(`UPDATE strata_node SET status=?,revision=revision+1,updated_at=?
    WHERE matter_id=? AND node_id=? AND condition_id=?`, edit.previous_node_status, now, matterId, edit.node_id, edit.condition_id)
  return { data: {}, revision: Number(condition.revision) + 1, userCommit: true, events: [factPatch(sql, matterId)] }
}
