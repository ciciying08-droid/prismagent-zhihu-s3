import { LAB_TOPIC } from '../b1/core/topic-revision'
import type { LabValue, LabVariableSpec } from '@prism/shared/domain/types'
import { ApiError } from '../../lib/errors'
import type { SqlExecutor } from '../../store/schema'
import { eventPatch, type CommandContext, type CommandResult } from '../b1/core/command'
import { sampleMetrics } from './sample-metrics'
import { projectControls } from '../b1/core/projection'

export function assertLabReady(sql: SqlExecutor, matterId: string) {
  if (!sql.exec('SELECT lab_ready FROM matter_state WHERE matter_id=?', matterId).one().lab_ready) {
    throw new ApiError(422, 'RULE_VIOLATION', '请先确认比较方案。', { reason: 'lab_not_ready' })
  }
}

function invalidValue(field = 'value'): never {
  throw new ApiError(400, 'INVALID_ARGUMENT', '取值与变量类型或选项不符。', { field })
}

export function normalizeVariableValue(kind: LabVariableSpec['kind'], spec: Pick<LabVariableSpec,'min' | 'max' | 'options'>,
  value: LabValue, field = 'value'): LabValue {
  if (kind === 'constraint') return typeof value === 'string' ? value : invalidValue(field)
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value)) return invalidValue(field)
  if (kind === 'number') {
    if (typeof spec.min !== 'number' || typeof spec.max !== 'number' || !Number.isFinite(spec.min) || !Number.isFinite(spec.max) ||
        spec.min > spec.max) return invalidValue(field)
    return Math.max(spec.min, Math.min(spec.max, value))
  }
  if (!Number.isInteger(value) || value < 0 || value >= (spec.options?.length ?? (kind === 'binary' ? 2 : 0))) return invalidValue(field)
  return value
}

export function setLabValue({ sql, command, matterId: scope, now }: CommandContext): CommandResult {
  const matterId = scope!, id = String(command.id)
  assertLabReady(sql, matterId)
  let value = command.value as LabValue
  const condition = sql.exec('SELECT verified_value FROM lab_condition WHERE matter_id=? AND condition_id=? AND in_lab=1',
    matterId, id).toArray()[0]
  if (condition) {
    if (condition.verified_value !== null) throw new ApiError(422, 'RULE_VIOLATION', '已核实的条件已锁定。', { reason: 'condition_verified' })
    if (value !== null && value !== 0 && value !== 1) invalidValue()
    sql.exec('UPDATE lab_condition SET current_value=?,updated_at=? WHERE matter_id=? AND condition_id=?', value, now, matterId, id)
  } else {
    const row = sql.exec(`SELECT * FROM lab_variable WHERE matter_id=? AND topic_revision=${LAB_TOPIC} AND (variable_id=? OR (origin='metric' AND 'metric/'||metric_key=?))`,
      matterId, id, id).toArray()[0]
    if (!row || row.origin === 'metric' && !sampleMetrics(sql, matterId).some(metric => metric.id === row.metric_key)) {
      throw new ApiError(404, 'NOT_FOUND', '找不到该变量。')
    }
    if (row.fixed_value_json != null && JSON.parse(String(row.fixed_value_json)) !== null) {
      throw new ApiError(422, 'RULE_VIOLATION', '固定条件已锁定。', { reason: 'condition_verified' })
    }
    const spec = JSON.parse(String(row.spec_json))
    value = normalizeVariableValue(row.kind as LabVariableSpec['kind'], spec, value)
    sql.exec('UPDATE lab_variable SET current_value_json=?,updated_at=? WHERE variable_id=?', JSON.stringify(value), now, row.variable_id)
  }
  return { data: {}, userCommit: true, events: [eventPatch(projectControls(sql, matterId))] }
}
