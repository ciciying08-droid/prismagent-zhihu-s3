import { metricIssueCodes } from './0003_metric_issue_codes.mts'
import { CALL_KINDS, CHAIN_STEPS, ERROR_CODES, type CallKind } from '@prism/shared'

export type MetricSqlValue = string | number | null
export type MetricSql = (statement: string, ...bindings: MetricSqlValue[]) => Record<string, MetricSqlValue>[]

const counts = {
  turnIndex: 'turn_index',
  firstVisibleMs: 'first_visible_ms',
  totalMs: 'total_ms',
  inputTokens: 'input_tokens',
  cachedInputTokens: 'cached_input_tokens',
  outputTokens: 'output_tokens',
  costMicroCny: 'cost_micro_cny',
} as const

type CountField = keyof typeof counts
type CountColumn = (typeof counts)[CountField]
const countFields = Object.entries(counts) as [CountField, CountColumn][]
const countColumns = countFields.map(([, column]) => column)
const metricColumns = [
  'metric_id', 'matter_id', 'request_id', 'task_id', 'run_id', 'call_kind',
  'chain_step', 'model_name', 'prompt_version', 'material_ids_json', 'error_code', 'created_at', ...countColumns,
] as const
type StoredMetric = Record<(typeof metricColumns)[number], MetricSqlValue>
const maxMaterialIds = 64
const maxMetricTimestamp = Date.parse('9999-12-31T15:59:59.999Z')
const errorCodes: ReadonlySet<string> = new Set([...ERROR_CODES, 'NO_MATERIAL_TEXT'])
const modelNames: ReadonlySet<string> = new Set(['deepseek-flash'])

export interface TurnMetricRow extends Partial<Record<CountField, number>> {
  metricId: string
  matterId?: string
  requestId?: string
  taskId?: string
  runId?: string
  callKind: CallKind
  chainStep?: string
  modelName?: string
  promptVersion?: string
  materialIdsJson?: string
  errorCode?: string
  issueCodes?: string
  createdAt: number
}

export interface MetricWriteResult { conflicts: CountField[] }

export function isMetricId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
}

function isMetricCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function metricErrorCode(code: string): string {
  return errorCodes.has(code) ? code : 'INTERNAL_ERROR'
}

function hasPromptVersion(value: unknown, callKind: unknown): value is string {
  return typeof value === 'string' && /^(?:A[1-6]|A1\.chat)\.v[1-9][0-9]{0,3}$/.test(value) && value.startsWith(`${callKind}.`)
}

function parseMaterialIds(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 4096) return null
  try {
    const ids: unknown = JSON.parse(value)
    return Array.isArray(ids) && ids.length <= maxMaterialIds && ids.every(isMetricId) ? JSON.stringify(ids) : null
  } catch {
    return null
  }
}

function fromReport(row: TurnMetricRow): StoredMetric {
  for (const [field] of countFields) {
    if (row[field] != null && !isMetricCount(row[field])) throw new Error('metrics: invalid metric count')
  }
  if (!isMetricCount(row.createdAt) || row.createdAt > maxMetricTimestamp ||
    !isMetricId(row.metricId) || [row.matterId, row.requestId, row.taskId, row.runId].some(id => id != null && !isMetricId(id)) ||
    (row.inputTokens != null && row.cachedInputTokens != null && row.cachedInputTokens > row.inputTokens)) {
    throw new Error('metrics: invalid metric')
  }
  if (!(CALL_KINDS as readonly string[]).includes(row.callKind) ||
    (row.chainStep != null && !(CHAIN_STEPS as readonly string[]).includes(row.chainStep)) ||
    (row.modelName != null && !modelNames.has(row.modelName)) ||
    (row.promptVersion != null && !hasPromptVersion(row.promptVersion, row.callKind))) {
    throw new Error('metrics: invalid metric classification')
  }
  const materialIds = parseMaterialIds(row.materialIdsJson)
  if (row.materialIdsJson != null && materialIds === null) throw new Error('metrics: invalid material IDs')

  return {
    metric_id: row.metricId, matter_id: row.matterId ?? null, request_id: row.requestId ?? null,
    task_id: row.taskId ?? null, run_id: row.runId ?? null,
    call_kind: row.callKind, chain_step: row.chainStep ?? null, model_name: row.modelName ?? null,
    prompt_version: row.promptVersion ?? null, material_ids_json: materialIds,
    error_code: row.errorCode == null ? null : metricErrorCode(row.errorCode), created_at: row.createdAt,
    turn_index: row.turnIndex ?? null, first_visible_ms: row.firstVisibleMs ?? null, total_ms: row.totalMs ?? null,
    input_tokens: row.inputTokens ?? null, cached_input_tokens: row.cachedInputTokens ?? null,
    output_tokens: row.outputTokens ?? null, cost_micro_cny: row.costMicroCny ?? null,
  }
}

function mergeCounts(previous: StoredMetric, incoming: StoredMetric): MetricWriteResult {
  const conflicts: CountField[] = []
  const inputWasKnown = previous.input_tokens !== null
  for (const [field, column] of countFields) {
    const value = incoming[column]
    if (value === null) continue
    if (previous[column] === null) previous[column] = value
    else if (previous[column] !== value) conflicts.push(field)
  }

  // 单独补报的两项也必须相容，保留先前已知的一项。
  if (typeof previous.cached_input_tokens === 'number' && typeof previous.input_tokens === 'number' &&
    previous.cached_input_tokens > previous.input_tokens) {
    if (inputWasKnown) {
      previous.cached_input_tokens = null
      conflicts.push('cachedInputTokens')
    } else {
      previous.input_tokens = null
      conflicts.push('inputTokens')
    }
  }
  return { conflicts }
}

function saveNumbers(sql: MetricSql, row: StoredMetric): void {
  sql(`UPDATE turn_metric SET run_id = ?, ${countColumns.map(column => `${column} = ?`).join(', ')} WHERE metric_id = ?`,
    row.run_id, ...countColumns.map(column => row[column]), row.metric_id)
}

/** 调用方在事务内按 metric_id 和非空 run_id 识别重报。SQLite 约束错误直接返回。 */
export function writeMetric(sql: MetricSql, report: TurnMetricRow): MetricWriteResult {
  const incoming = fromReport(report)
  const issueCodes = typeof report.issueCodes === 'string' && report.issueCodes.length <= 4096
    ? metricIssueCodes(report.callKind, report.issueCodes.split(',')) ?? null : null
  const existing = sql('SELECT * FROM turn_metric WHERE metric_id = ? OR run_id = ?', incoming.metric_id, incoming.run_id) as StoredMetric[]
  if (existing.length > 1) throw new Error('metrics: metric identity conflict')
  const previous = existing[0]
  if (!previous) {
    sql(`INSERT INTO turn_metric (${metricColumns.join(', ')}, issue_codes) VALUES (${metricColumns.map(() => '?').join(', ')}, ?)`,
      ...metricColumns.map(column => incoming[column]), issueCodes)
    return { conflicts: [] }
  }
  if (previous.run_id !== null && incoming.run_id !== null && previous.run_id !== incoming.run_id) {
    throw new Error('metrics: metric identity conflict')
  }
  previous.run_id ??= incoming.run_id
  const result = mergeCounts(previous, incoming)
  saveNumbers(sql, previous)
  if (issueCodes) sql('UPDATE turn_metric SET issue_codes = COALESCE(issue_codes, ?) WHERE metric_id = ?', issueCodes, previous.metric_id)
  return result
}

/** 只用于全局库。调用方在同一事务内执行数据合并、建索引和登记版本。 */
export function migrateUniqueMetricRun(sql: MetricSql, appliedAt: number): number {
  if (sql('SELECT version FROM schema_migration WHERE version = 2').length > 0) return 0
  if (sql('SELECT version FROM schema_migration WHERE version = 1').length !== 1) {
    throw new Error('metrics: missing schema version 1')
  }

  const firstByRun = new Map<string, StoredMetric>()
  let conflicts = 0
  const rows = sql('SELECT CAST(rowid AS TEXT) AS storage_row_id, * FROM turn_metric ORDER BY rowid')
  for (const raw of rows) {
    const row = raw as StoredMetric
    if (!isMetricId(row.metric_id)) {
      // 旧库里不符合编号契约的主键换为无内容编号，保留其数字和时间。
      let ordinal = BigInt(raw.storage_row_id as string)
      let replacement: string
      do {
        const suffix = BigInt.asUintN(60, ordinal++).toString(16).padStart(15, '0')
        replacement = `00000000-0000-7000-8${suffix.slice(0, 3)}-${suffix.slice(3)}`
      } while (sql('SELECT metric_id FROM turn_metric WHERE metric_id = ?', replacement).length > 0)
      sql('UPDATE turn_metric SET metric_id = ? WHERE metric_id = ?', replacement, row.metric_id)
      row.metric_id = replacement
    }
    for (const column of ['matter_id', 'request_id', 'task_id', 'run_id'] as const) {
      if (!isMetricId(row[column])) row[column] = null
    }
    if (typeof row.model_name !== 'string' || !modelNames.has(row.model_name)) row.model_name = null
    if (!hasPromptVersion(row.prompt_version, row.call_kind)) row.prompt_version = null
    row.material_ids_json = parseMaterialIds(row.material_ids_json)
    if (typeof row.error_code === 'string') row.error_code = metricErrorCode(row.error_code)
    for (const column of countColumns) {
      if (!isMetricCount(row[column])) row[column] = null
    }
    if (typeof row.cached_input_tokens === 'number' && typeof row.input_tokens === 'number' &&
      row.cached_input_tokens > row.input_tokens) {
      row.cached_input_tokens = null
      conflicts += 1
    }

    const runId = row.run_id
    const previous = typeof runId === 'string' ? firstByRun.get(runId) : undefined
    if (previous) {
      conflicts += mergeCounts(previous, row).conflicts.length
      saveNumbers(sql, previous)
      sql('DELETE FROM turn_metric WHERE metric_id = ?', row.metric_id)
      continue
    }
    if (typeof runId === 'string') firstByRun.set(runId, row)
    saveNumbers(sql, row)
    sql(`UPDATE turn_metric SET matter_id = ?, request_id = ?, task_id = ?, model_name = ?,
      prompt_version = ?, material_ids_json = ?, error_code = ? WHERE metric_id = ?`,
      row.matter_id, row.request_id, row.task_id, row.model_name, row.prompt_version, row.material_ids_json,
      row.error_code, row.metric_id)
  }
  sql('CREATE UNIQUE INDEX uq_turn_metric_run ON turn_metric (run_id) WHERE run_id IS NOT NULL')
  sql('INSERT INTO schema_migration (version, name, applied_at) VALUES (2, ?, ?)', '0002_unique_metric_run', appliedAt)
  return conflicts
}
