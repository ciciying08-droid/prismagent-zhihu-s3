import { DurableObject } from 'cloudflare:workers'
import { testerCapacity } from '../ops/test-invites'
import {
  isMetricId, metricErrorCode, migrateUniqueMetricRun, writeMetric, type MetricSql, type MetricSqlValue, type MetricWriteResult, type TurnMetricRow,
} from '../../../scripts/sql/0002_unique_metric_run.mjs'
import { migrateMetricIssueCodes } from '../../../scripts/sql/0003_metric_issue_codes.mjs'
export type { TurnMetricRow } from '../../../scripts/sql/0002_unique_metric_run.mjs'
import { readZhihuQuota, type QuotaReading, type SearchPermit } from '../sources/search-quota'
import type { SearchEndpoint, SearchEnv } from '../sources/zhihu'
import { AdminRate, ADMIN_RATE_OBJECT } from '../ops/admin-rate'
import { sameProof, type EarlyPoint, type RestoreStage, type RestoreTarget } from '../ops/preview-pitr'
import { recoveryEnabled, previewPitrEnabled } from '../ops/recovery-access'
import type { LocalRecoveryLock, RecoveryProof } from '../ops/local-recovery'
import type { Env as AppEnv } from '../env'
import type { VisitorDO } from './visitor'
import type { MatterDO } from './matter'
import { VisitorRecovery } from '../ops/visitor-recovery'
import { costMicroCny, pricePeriodAt, PRICE_VERSION, type PricePeriod } from '../ops/deepseek-price'

/**
 * T05 预算、监控与恢复界限（02 §3.5、§5.7、03 §3.2、§9.2）
 *
 * 单实例 MetricsDO（名称 "global"）：
 * - SQLite：turn_metric（指标）、deleted_visitor（删除标记）
 * - 对象内置同步 KV（ctx.storage.kv）：日预算账本、运行预留、模式、知乎余额缓存、恢复界限
 *
 * 新建示例按模式与账本选择来源。replay 期间拒绝新付费许可，已发许可仍按原账本结算。
 */

// ===== 迁移（与 scripts/sql/schema.sql 的 global 表一致）=====

const MIGRATION_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS schema_migration (
  version    INTEGER PRIMARY KEY,
  name       TEXT    NOT NULL,
  applied_at INTEGER NOT NULL
) STRICT;
`

const INIT_SQL = `
CREATE TABLE IF NOT EXISTS deleted_visitor (
  user_id    TEXT    PRIMARY KEY,
  deleted_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS turn_metric (
  metric_id           TEXT    PRIMARY KEY,
  matter_id           TEXT,
  request_id          TEXT,
  task_id             TEXT,
  run_id              TEXT,
  turn_index          INTEGER,
  call_kind           TEXT    NOT NULL CHECK (call_kind IN ('A1','A2','A3','A4','A5','A6')),
  chain_step          TEXT    CHECK (chain_step IN ('A2','A3_1','A3_2','A4')),
  model_name          TEXT,
  prompt_version      TEXT,
  material_ids_json   TEXT,
  first_visible_ms    INTEGER CHECK (first_visible_ms >= 0),
  total_ms            INTEGER CHECK (total_ms >= 0),
  input_tokens        INTEGER CHECK (input_tokens >= 0),
  cached_input_tokens INTEGER CHECK (cached_input_tokens >= 0),
  output_tokens       INTEGER CHECK (output_tokens >= 0),
  cost_micro_cny      INTEGER CHECK (cost_micro_cny >= 0),
  error_code          TEXT,
  created_at          INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_turn_metric_created ON turn_metric (created_at);
CREATE INDEX IF NOT EXISTS idx_turn_metric_kind    ON turn_metric (call_kind, created_at);
`

// ===== KV 键约定 =====
// mode                       → 'live' | 'replay'
// budget:{YYYYMMDD}:settled → 当日已结算（微元）
// budget:{YYYYMMDD}:reserved→ 当日仍占用的预留（微元）
// reserve:{runId}           → ReservationRecord
// settle:{runId}            → SettleResult（幂等回执）
// zhihu:quota               → ZhihuQuotaCache
// boundary:{userId}         → VisitorBoundary
// budget:overrun            → true（实费大于预留，阻断新的真实调用）

// ===== 类型 =====

export interface ReserveParams {
  /** 唯一运行编号。 */
  runId: string
  /** 候选输入上界 I = 实际 HTTP body 的 UTF-8 字节数 + 16 × 消息数 + 512。 */
  inputBytes: number
  /** 本次调用的 max_tokens（02 §3.5 表格，O）。 */
  outputTokens: number
}

export interface ReserveResult {
  /** true = 本次获得可发送一次的许可；false = 已有预留（返回原状态）或拒绝。 */
  granted: boolean
  /** 预留金额（微元）。 */
  reservedMicroCny: number
  /** granted=false 时的原因；重复且参数相同则无 reason。 */
  reason?: 'budget_exhausted' | 'duplicate_params_mismatch' | 'invalid_quote'
}

interface ReservationRecord extends ReserveParams {
  reservedMicroCny: number
  reserveDate: string
  reservedAt: number
  priceVersion: string
  pricePeriod: PricePeriod
  usage?: Usage
}

interface Usage {
  inputTokens: number | null
  cachedInputTokens: number | null
  outputTokens: number | null
}

export interface SettleParams extends Partial<Usage> {
  runId: string
}

export interface SettleResult {
  /** null 表示实费待核对，当前预留继续占用。 */
  actualCostMicroCny: number | null
  releasedMicroCny: number
}

type BudgetReceipt =
  | { state: 'settled' | 'released'; actualCostMicroCny: number; releasedMicroCny: number }
  | { state: 'reconcile'; evidence: Usage }

const PENDING: SettleResult = { actualCostMicroCny: null, releasedMicroCny: 0 }

export interface GroupMetrics {
  date: string
  callKind: string
  attempts: number
  successes: number
  successRate: number | null
  firstVisibleP50Ms: number | null
  firstVisibleP90Ms: number | null
  totalP50Ms: number | null
  totalP90Ms: number | null
  inputTokensSum: number
  cachedInputTokensSum: number
  outputTokensSum: number
  costCny: number | null
  costSampleCount: number
  errorCounts: Record<string, number>
}

export interface AdminMetricsData {
  mode: 'live' | 'replay'
  dayBudgetCny: number
  daySpentCny: number
  dayReservedCny: number
  dayAvailableCny: number
  quota: { available: number | null; fetchedAt: number | null }
  estimatedDoGbSeconds: number
  groups: GroupMetrics[]
}

interface ZhihuQuotaCache { available: number; fetchedAt: number }

interface QuotaWindow { checkedAt: number; result: QuotaReading }
const QUOTA_WINDOW = 'zhihu:search-window'
const QUOTA_TTL_MS = 10 * 60_000

interface Env extends SearchEnv, Partial<Pick<AppEnv, 'PREVIEW_TEST_INVITES' | 'PREVIEW_PITR' | 'LOCAL_RECOVERY' | 'MODEL_MODE' | 'VISITORS' | 'MATTERS'>> {
  DAILY_BUDGET_CNY?: string
}

type PreviewSeats = { members: string[]; expiresAt: number; revoked?: boolean }

// ===== MetricsDO =====

export class MetricsDO extends DurableObject<Env> {
  #sql = this.ctx.storage.sql
  #kv = this.ctx.storage.kv
  #initialized = false
  #adminRate = new AdminRate(this.ctx)

  #quotaRefresh?: Promise<void>
  #quotaFetch: typeof fetch

  constructor(ctx: DurableObjectState, env: Env, quotaFetch: typeof fetch = fetch) {
    super(ctx, env)
    this.#quotaFetch = quotaFetch
  }

  claimPreviewTester(userId: string, expiresAt: number): 'ok' | 'full' | 'closed' {
    if (this.env.PREVIEW_TEST_INVITES !== '1' || !this.ctx.id.name?.startsWith('preview-test-invite:')) return 'closed'
    return this.ctx.storage.transactionSync(() => {
      const seats = this.#kv.get<PreviewSeats>('seats') ?? { members: [], expiresAt }
      if (seats.revoked || seats.expiresAt !== expiresAt || expiresAt <= Date.now()) return 'closed'
      if (seats.members.includes(userId)) return 'ok'
      if (seats.members.length >= testerCapacity) return 'full'
      this.#kv.put('seats', { ...seats, members: [...seats.members, userId] })
      return 'ok'
    })
  }

  hasPreviewTester(userId: string): boolean {
    if (this.env.PREVIEW_TEST_INVITES !== '1' || !this.ctx.id.name?.startsWith('preview-test-invite:')) return false
    const seats = this.#kv.get<PreviewSeats>('seats')
    return !!seats && !seats.revoked && seats.expiresAt > Date.now() && seats.members.includes(userId)
  }

  revokePreviewTesters(): void {
    if (this.env.PREVIEW_TEST_INVITES !== '1' || !this.ctx.id.name?.startsWith('preview-test-invite:')) throw Error('Preview invitation unavailable')
    this.#kv.put('seats', { revoked: true, members: [], expiresAt: 0 } satisfies PreviewSeats)
  }

  /** 惰性建表：对象首次被访问时执行。 */
  private ensureInitialized(): void {
    if (this.#initialized) return
    const conflicts = this.ctx.storage.transactionSync(() => {
      this.#sql.exec(MIGRATION_TABLE_SQL)
      const now = Date.now()
      if (this.#sql.exec('SELECT version FROM schema_migration WHERE version = 1').toArray().length === 0) {
        this.#sql.exec(INIT_SQL)
        this.#sql.exec('INSERT INTO schema_migration (version, name, applied_at) VALUES (1, ?, ?)', '0001_init', now)
      }
      const conflicts = migrateUniqueMetricRun(this.metricSql, now)
      migrateMetricIssueCodes(this.metricSql, now)
      return conflicts
    })
    if (conflicts > 0) console.warn('metrics: v2 metric count conflicts', conflicts)
    this.#initialized = true
  }

  private dailyLimit(): number | null {
    const stored = this.#kv.get<number>('daily_limit_micro_cny')
    if (stored !== undefined) return isNonNegativeInteger(stored) ? stored : null
    const configured = (this.env.DAILY_BUDGET_CNY ?? '10').trim()
    if (!/^\d+(?:\.\d{1,6})?$/.test(configured)) return null
    const [whole, fraction = ''] = configured.split('.')
    const amount = Number(whole + fraction.padEnd(6, '0'))
    return isNonNegativeInteger(amount) ? amount : null
  }

  // ---------------------------------------------------------------------------
  // 预留（T03 在最终发起付费 HTTP 请求之前调用）
  // ---------------------------------------------------------------------------

  /** Content-free fence survives PiRunDO.deleteAll(), including purge before first admission. */
  sealRun(runId: string): void {
    if (!isRunId(runId)) throw new Error('metrics: invalid run ID')
    this.#kv.put('sealed:' + runId, true)
  }

  isRunSealed(runId: string): boolean {
    return this.#kv.get('sealed:' + runId) === true
  }

  reserveVisitorRun(params: ReserveParams, owner: { userId: string; epoch: number }): ReserveResult {
    const state = this.visitorRecoveryState(owner.userId)
    if (state.status !== 'open' || state.epoch !== owner.epoch || state.operation?.allData && state.operation.pending) {
      return { granted: false, reservedMicroCny: 0, reason: 'invalid_quote' }
    }
    return this.reserve(params)
  }

  reserve(params: ReserveParams): ReserveResult {
    this.ensureInitialized()
    const { runId, inputBytes, outputTokens } = params
    const invalid: ReserveResult = { granted: false, reservedMicroCny: 0, reason: 'invalid_quote' }
    if (!isRunId(runId) || !isNonNegativeInteger(inputBytes) || !isNonNegativeInteger(outputTokens)) return invalid

    return this.ctx.storage.transactionSync(() => {
      if (this.isRunSealed(runId)) return invalid
      const key = `reserve:${runId}`
      const existing = this.#kv.get<ReservationRecord>(key)
      if (existing) {
        if (!isNonNegativeInteger(existing.reservedMicroCny)) return invalid
        if (existing.inputBytes === inputBytes && existing.outputTokens === outputTokens) {
          // 同一 run 的重放（包括跨日）不能再取得发送许可。
          return { granted: false, reservedMicroCny: existing.reservedMicroCny }
        }
        return { granted: false, reservedMicroCny: 0, reason: 'duplicate_params_mismatch' }
      }

      const rejected: ReserveResult = { granted: false, reservedMicroCny: 0, reason: 'budget_exhausted' }
      // 实费曾大于预留时阻断新的真实调用（02 §3.5 第 4 条）。
      if (this.getMode() === 'replay' || this.#kv.get<boolean>('budget:overrun') === true) return rejected

      const reservedMicroCny = costMicroCny(PRICE_VERSION, 'peak', inputBytes, 0, outputTokens)
      if (reservedMicroCny === null || reservedMicroCny === 0) return invalid

      const reservedAt = Date.now()
      const beijingTime = beijingTimeAt(reservedAt)
      const reserveDate = dateKeyFrom(beijingTime)
      const pricePeriod = pricePeriodAt(beijingTime)
      if (pricePeriod === null) return invalid

      const dateKey = `budget:${reserveDate}`
      const settled = this.#kv.get<number>(`${dateKey}:settled`) ?? 0
      const reserved = this.#kv.get<number>(`${dateKey}:reserved`) ?? 0
      const limit = this.dailyLimit()
      if (limit === null || !isNonNegativeInteger(settled) || !isNonNegativeInteger(reserved)) {
        return rejected
      }
      // 限额减去已结算若为负，就没有可分配的占用。
      if (reservedMicroCny > Math.max(0, limit - settled) - reserved) return rejected

      const reservation: ReservationRecord = {
        runId, inputBytes, outputTokens, reserveDate, reservedMicroCny, reservedAt, priceVersion: PRICE_VERSION, pricePeriod,
      }
      this.#kv.put(key, reservation)
      this.#kv.put(`${dateKey}:reserved`, reserved + reservedMicroCny)
      return { granted: true, reservedMicroCny }
    })
  }

  // ---------------------------------------------------------------------------
  // 结算（T03 拿到 usage 后调用；记账结回预留日）
  // ---------------------------------------------------------------------------

  settle(params: SettleParams): SettleResult {
    this.ensureInitialized()
    const { runId } = params
    if (!isRunId(runId)) throw new Error('metrics: invalid run ID')
    return this.ctx.storage.transactionSync(() => {
      const key = `reserve:${runId}`
      const reservation = this.#kv.get<ReservationRecord>(key)
      if (!reservation) throw new Error('metrics: reservation missing')

      const settleKey = `settle:${runId}`
      const prior = this.#kv.get<BudgetReceipt>(settleKey)
      if (prior) return this.replaySettlement(settleKey, prior, reservation, params)

      const usage = mergeUsage(reservation.usage, params)
      const { inputTokens, cachedInputTokens, outputTokens } = usage
      this.#kv.put(key, { ...reservation, usage })

      const { reserveDate, reservedMicroCny, priceVersion, pricePeriod } = reservation
      const dateKey = `budget:${reserveDate}`
      const settledSoFar = this.#kv.get<number>(`${dateKey}:settled`) ?? 0
      const reservedSoFar = this.#kv.get<number>(`${dateKey}:reserved`) ?? 0
      if (!isNonNegativeInteger(settledSoFar) || !isNonNegativeInteger(reservedSoFar) ||
        !isNonNegativeInteger(reservedMicroCny) || reservedSoFar < reservedMicroCny) {
        this.#kv.put('budget:overrun', true)
        return PENDING
      }
      if (!priceVersion || !pricePeriod) {
        this.#kv.put('budget:overrun', true)
        return PENDING
      }

      // 命中量未知时，已知输入全按命中价，得到可证实的最低费用。
      const cached = cachedInputTokens ?? inputTokens ?? 0
      const uncached = (inputTokens ?? cached) - cached
      const minimumCost = costMicroCny(priceVersion, pricePeriod, uncached, cached, outputTokens ?? 0)
      if (minimumCost === null || minimumCost > reservedMicroCny) this.#kv.put('budget:overrun', true)
      if (minimumCost === null || inputTokens === null || outputTokens === null ||
        (inputTokens > 0 && cachedInputTokens === null)) return PENDING

      const actualCostMicroCny = minimumCost
      const settled = settledSoFar + actualCostMicroCny
      if (!isNonNegativeInteger(settled)) {
        this.#kv.put('budget:overrun', true)
        return PENDING
      }

      const result = { actualCostMicroCny, releasedMicroCny: Math.max(0, reservedMicroCny - actualCostMicroCny) }
      this.#kv.put(`${dateKey}:settled`, settled)
      this.#kv.put(`${dateKey}:reserved`, reservedSoFar - reservedMicroCny)
      this.#kv.put(settleKey, { state: 'settled', ...result } satisfies BudgetReceipt)
      return result
    })
  }

  private replaySettlement(
    key: string, prior: BudgetReceipt, reservation: ReservationRecord, params: SettleParams,
  ): SettleResult {
    if (prior.state === 'reconcile') {
      const evidence = mergeUsage(prior.evidence, params)
      this.#kv.put(key, { state: 'reconcile', evidence } satisfies BudgetReceipt)
      return PENDING
    }
    const { actualCostMicroCny, releasedMicroCny } = prior
    if (!isNonNegativeInteger(actualCostMicroCny) || !isNonNegativeInteger(releasedMicroCny)) {
      this.#kv.put('budget:overrun', true)
      return PENDING
    }
    const reported = mergeUsage(undefined, params)
    if (actualCostMicroCny === 0 && hasPositiveUsage(reported)) {
      this.#kv.put(key, { state: 'reconcile', evidence: reported } satisfies BudgetReceipt)
      this.#kv.put('budget:overrun', true)
      return PENDING
    }
    mergeUsage(reservation.usage, params)
    return { actualCostMicroCny, releasedMicroCny }
  }

  /** 只有调用方已核实未收费，且本地没有收费反证时，才释放占用。 */
  release(runId: string): void {
    this.ensureInitialized()
    if (!isRunId(runId)) throw new Error('metrics: invalid run ID')
    this.ctx.storage.transactionSync(() => {
      const settleKey = `settle:${runId}`
      const prior = this.#kv.get<BudgetReceipt>(settleKey)
      const reservation = this.#kv.get<ReservationRecord>(`reserve:${runId}`)
      if (prior?.state === 'reconcile' || (prior && prior.actualCostMicroCny !== 0) ||
        hasPositiveUsage(reservation?.usage)) throw new Error('metrics: release conflicts with usage')
      if (prior || !reservation) return

      const { reserveDate, reservedMicroCny } = reservation
      const dateKey = `budget:${reserveDate}`
      const reservedSoFar = this.#kv.get<number>(`${dateKey}:reserved`) ?? 0
      if (!isNonNegativeInteger(reservedSoFar) || !isNonNegativeInteger(reservedMicroCny) || reservedSoFar < reservedMicroCny) {
        throw new Error('metrics: invalid reserved balance')
      }
      this.#kv.put(`${dateKey}:reserved`, reservedSoFar - reservedMicroCny)
      this.#kv.put(settleKey, {
        state: 'released', actualCostMicroCny: 0, releasedMicroCny: reservedMicroCny,
      } satisfies BudgetReceipt)
    })
  }

  // ---------------------------------------------------------------------------
  // 指标行（调用结束后写入；只含数字与编号）
  // ---------------------------------------------------------------------------

  private metricSql: MetricSql = (statement, ...bindings) => this.#sql.exec<Record<string, MetricSqlValue>>(statement, ...bindings).toArray()

  writeTurnMetric(row: TurnMetricRow): MetricWriteResult {
    this.ensureInitialized()
    return this.ctx.storage.transactionSync(() => writeMetric(this.metricSql, row))
  }

  takeAdminRequest(source: string): Promise<boolean> {
    this.ensureInitialized()
    if (this.ctx.id.name !== ADMIN_RATE_OBJECT || typeof source !== 'string' || !source || source.length > 64) {
      return Promise.resolve(false)
    }
    return this.#adminRate.take(source)
  }

  async alarm(): Promise<void> {
    this.ensureInitialized()
    await this.#adminRate.alarm()
  }

  // ---------------------------------------------------------------------------
  // 模式（04 §2.3 POST /admin/mode）
  // ---------------------------------------------------------------------------

  switchMode(mode: 'live' | 'replay'): { mode: 'live' | 'replay' } {
    this.ensureInitialized()
    this.#kv.put('mode', mode)
    return { mode }
  }

  /** Creation reads only the current mode and ledger totals, never the metrics history. */
  sampleCreationMode(): 'live' | 'replay' {
    if (this.getMode() === 'replay' || this.#kv.get<boolean>('budget:overrun')) return 'replay'
    const key = 'budget:' + dateKeyFrom(beijingTimeAt(Date.now()))
    const spent = this.#kv.get<number>(key + ':settled') ?? 0
    const reserved = this.#kv.get<number>(key + ':reserved') ?? 0
    const limit = this.dailyLimit()
    return limit !== null && isNonNegativeInteger(spent) && isNonNegativeInteger(reserved) && limit - spent > reserved
      ? 'live' : 'replay'
  }

  getMode(): 'live' | 'replay' {
    this.ensureInitialized()
    return (this.#kv.get<string>('mode') as 'live' | 'replay') ?? 'live'
  }

  // ---------------------------------------------------------------------------
  // 汇总（04 §2.3 GET /admin/metrics?days=1..7）
  // ---------------------------------------------------------------------------

  getAdminMetrics(days = 1, today?: string): AdminMetricsData {
    this.ensureInitialized()
    const now = Date.now()
    const date = today ?? dateKeyFrom(beijingTimeAt(now))
    const dateKey = `budget:${date}`
    const limit = this.dailyLimit()
    const settled = this.#kv.get<number>(`${dateKey}:settled`) ?? 0
    const reserved = this.#kv.get<number>(`${dateKey}:reserved`) ?? 0

    if (limit === null || !isNonNegativeInteger(settled) || !isNonNegativeInteger(reserved)) {
      throw new Error('metrics: invalid budget ledger')
    }
    const clamped = Math.min(Math.max(1, Math.floor(days)), 7)
    const since = beijingDateStartUtcMs(subtractDays(date, clamped - 1))
    const until = beijingDateStartUtcMs(date) + 86_400_000

    type RawRow = Record<string, string | number | null>
    const rows = this.#sql.exec<RawRow>(`
      SELECT
        strftime('%Y%m%d', created_at / 1000, 'unixepoch', '+8 hours') AS date_str,
        call_kind,
        COUNT(*) AS attempts,
        SUM(CASE WHEN error_code IS NULL THEN 1 ELSE 0 END) AS successes,
        SUM(CAST(input_tokens AS REAL)) AS input_tokens_sum,
        SUM(CAST(cached_input_tokens AS REAL)) AS cached_input_tokens_sum,
        SUM(CAST(output_tokens AS REAL)) AS output_tokens_sum,
        SUM(CAST(cost_micro_cny AS REAL)) AS cost_micro_sum,
        COUNT(cost_micro_cny) AS cost_sample_count
      FROM turn_metric
      WHERE created_at >= ? AND created_at < ?
      GROUP BY date_str, call_kind
      ORDER BY date_str DESC, call_kind
    `, since, until).toArray()

    const errRows = this.#sql.exec<RawRow>(`
      SELECT strftime('%Y%m%d', created_at / 1000, 'unixepoch', '+8 hours') AS date_str,
             call_kind, error_code, COUNT(*) AS cnt
      FROM turn_metric
      WHERE created_at >= ? AND created_at < ? AND error_code IS NOT NULL
      GROUP BY date_str, call_kind, error_code
    `, since, until).toArray()

    const errMap = new Map<string, Record<string, number>>()
    for (const e of errRows) {
      const key = `${e.date_str}:${e.call_kind}`
      const m = errMap.get(key) ?? {}
      const errorCode = metricErrorCode(String(e.error_code))
      m[errorCode] = (m[errorCode] ?? 0) + Number(e.cnt)
      errMap.set(key, m)
    }

    const groups: GroupMetrics[] = rows.map(r => {
      const attempts = Number(r.attempts)
      const successes = Number(r.successes)
      const samples = this.latencySamples(String(r.date_str), String(r.call_kind))
      return {
        date: String(r.date_str),
        callKind: String(r.call_kind),
        attempts,
        successes,
        successRate: attempts > 0 ? successes / attempts : null,
        firstVisibleP50Ms: percentile(samples.firstVisible, 0.5),
        firstVisibleP90Ms: percentile(samples.firstVisible, 0.9),
        totalP50Ms: percentile(samples.total, 0.5),
        totalP90Ms: percentile(samples.total, 0.9),
        inputTokensSum: Number(r.input_tokens_sum ?? 0),
        cachedInputTokensSum: Number(r.cached_input_tokens_sum ?? 0),
        outputTokensSum: Number(r.output_tokens_sum ?? 0),
        costCny: isNonNegativeInteger(r.cost_micro_sum) ? r.cost_micro_sum / 1_000_000 : null,
        costSampleCount: Number(r.cost_sample_count),
        errorCounts: errMap.get(`${r.date_str}:${r.call_kind}`) ?? {},
      }
    })

    const quota = this.#kv.get<ZhihuQuotaCache>('zhihu:quota')
    const doSeconds = this.#kv.get<number>(`do-seconds:${dateKeyFrom(new Date(now))}`) ?? 0
    return {
      mode: this.getMode(),
      dayBudgetCny: limit / 1_000_000,
      daySpentCny: settled / 1_000_000,
      dayReservedCny: reserved / 1_000_000,
      dayAvailableCny: Math.max(0, Math.max(0, limit - settled) - reserved) / 1_000_000,
      quota: { available: quota?.available ?? null, fetchedAt: quota?.fetchedAt ?? null },
      estimatedDoGbSeconds: Math.round(doSeconds * 128 / 1000),
      groups,
    }
  }

  /** 取出一组有指标的耗时样本，空样本返回空数组（分位数为 null）。 */
  private latencySamples(dateStr: string, callKind: string): { firstVisible: number[]; total: number[] } {
    const start = beijingDateStartUtcMs(dateStr)
    const rows = this.#sql.exec<Record<string, number | null>>(
      `SELECT first_visible_ms, total_ms FROM turn_metric
       WHERE call_kind = ? AND created_at >= ? AND created_at < ?`,
      callKind, start, start + 86_400_000,
    ).toArray()
    return {
      firstVisible: rows.map(r => r.first_visible_ms).filter((v): v is number => v != null).sort((a, b) => a - b),
      total: rows.map(r => r.total_ms).filter((v): v is number => v != null).sort((a, b) => a - b),
    }
  }

  // ---------------------------------------------------------------------------
  // 知乎余额缓存与对象时长计数（B4、T12 写入）
  // ---------------------------------------------------------------------------

  private async refreshZhihuQuota(checkedAt: number, secret: string): Promise<void> {
    // A lost response or an eviction still consumes this ten-minute refresh opportunity.
    this.#kv.put<QuotaWindow>(QUOTA_WINDOW, { checkedAt, result: { ok: false, reason: 'unavailable' } })
    const result = await readZhihuQuota(secret, this.#quotaFetch)
    this.ctx.storage.transactionSync(() => {
      this.#kv.put<QuotaWindow>(QUOTA_WINDOW, { checkedAt, result })
      if (result.ok) {
        const { zhihu_search, global_search } = result.remaining
        if (zhihu_search !== null && global_search !== null && Number.isSafeInteger(zhihu_search + global_search)) {
          this.updateZhihuQuota(zhihu_search + global_search)
        }
      }
    })
  }

  async claimZhihuSearch(endpoint: SearchEndpoint): Promise<SearchPermit> {
    this.ensureInitialized()
    if (endpoint !== 'zhihu_search' && endpoint !== 'global_search') return { ok: false, reason: 'unavailable' }
    if (this.env.ZHIHU_MODE !== 'live' || !this.env.ZHIHU_ACCESS_SECRET?.trim()) return { ok: false, reason: 'auth' }
    const now = Date.now()
    const window = this.#kv.get<QuotaWindow>(QUOTA_WINDOW)
    if (!this.#quotaRefresh && (!window || now >= window.checkedAt + QUOTA_TTL_MS)) {
      this.#quotaRefresh = this.refreshZhihuQuota(now, this.env.ZHIHU_ACCESS_SECRET)
        .finally(() => { this.#quotaRefresh = undefined })
      this.ctx.waitUntil(this.#quotaRefresh)
    }
    if (this.#quotaRefresh) await this.#quotaRefresh

    // Read and debit together after the shared refresh. No await can interleave two grants.
    return this.ctx.storage.transactionSync((): SearchPermit => {
      const fresh = this.#kv.get<QuotaWindow>(QUOTA_WINDOW)
      const at = Date.now()
      if (!fresh || !isNonNegativeInteger(fresh.checkedAt) || at < fresh.checkedAt || at >= fresh.checkedAt + QUOTA_TTL_MS) {
        return { ok: false, reason: 'unavailable' }
      }
      if (!fresh.result.ok) return fresh.result
      const remaining = fresh.result.remaining[endpoint]
      if (remaining === null || !isNonNegativeInteger(remaining)) return { ok: false, reason: 'unavailable' }
      if (remaining === 0) return { ok: false, reason: 'rate_limited' }
      fresh.result.remaining[endpoint] = remaining - 1
      this.#kv.put(QUOTA_WINDOW, fresh)
      return { ok: true, until: fresh.checkedAt + QUOTA_TTL_MS }
    })
  }

  updateZhihuQuota(available: number): void {
    this.ensureInitialized()
    this.#kv.put('zhihu:quota', { available, fetchedAt: Date.now() })
  }

  /** 来自运行或订阅的稳定事件编号，按实际事件的 UTC 日累计。 */
  addDoSeconds(eventId: string, occurredAt: number, seconds: number): void {
    this.ensureInitialized()
    if (!isMetricId(eventId) || !isNonNegativeInteger(occurredAt) || occurredAt > Date.now() ||
      !Number.isFinite(seconds) || seconds < 0) throw new Error('metrics: invalid object duration')

    this.ctx.storage.transactionSync(() => {
      const eventKey = `do-duration:${eventId}`
      const previous = this.#kv.get<{ occurredAt: number; seconds: number }>(eventKey)
      if (previous) {
        if (previous.occurredAt !== occurredAt || previous.seconds !== seconds) throw new Error('metrics: duration conflict')
        return
      }

      const key = `do-seconds:${dateKeyFrom(new Date(occurredAt))}`
      const old = this.#kv.get<number>(key) ?? 0
      const total = old + seconds
      if (!Number.isFinite(old) || old < 0 || !Number.isFinite(total) || total > Number.MAX_SAFE_INTEGER) {
        throw new Error('metrics: invalid object duration total')
      }
      this.#kv.put(key, total)
      this.#kv.put(eventKey, { occurredAt, seconds })
    })
  }

  // ---------------------------------------------------------------------------
  // 恢复界限（03 §9.2）：每位访客一条无正文记录
  // ---------------------------------------------------------------------------

  visitorRecoveryState(userId: string) {
    this.ensureInitialized()
    return new VisitorRecovery(this.ctx.storage).state(userId)
  }

  beginVisitorCleanup(userId: string, id: string, expected: number, allData: boolean) {
    this.ensureInitialized()
    if (this.#kv.get('maintenance:' + userId)) return null
    return new VisitorRecovery(this.ctx.storage).begin(userId, id, expected, allData)
  }

  completeVisitorCleanup(userId: string, id: string, generation: number) {
    this.ensureInitialized()
    if (this.#kv.get('maintenance:' + userId)) return false
    return new VisitorRecovery(this.ctx.storage).complete(userId, id, generation)
  }

  /** Shared isolation and capture for fake-upstream recovery drills. Metrics storage never participates in restore. */
  isolateLocalVisitor(userId: string) {
    this.ensureInitialized()
    if (!this.recoveryAvailable()) return null
    return this.ctx.storage.transactionSync(() => {
      const key = 'maintenance:' + userId
      const recovery = new VisitorRecovery(this.ctx.storage)
      const state = recovery.state(userId)
      const existing = this.#kv.get<LocalRecoveryLock>(key)
      if (state.status === 'isolated') return existing && !!existing.platform === previewPitrEnabled(this.env) ? existing.id : null
      if (state.status !== 'open' || state.generation === null || state.operation?.pending) return null
      const lock = { id: crypto.randomUUID(), generation: state.generation, startedAt: Date.now(), platform: previewPitrEnabled(this.env) }
      this.#kv.put(key, lock)
      this.#kv.put('recovery-epoch:' + userId, state.epoch + 1)
      return lock.id
    })
  }

  localRecoveryPhase(userId: string, lockId: string, capture: boolean) {
    if (!this.recoveryAvailable()) return false
    const lock = this.#kv.get<LocalRecoveryLock>('maintenance:' + userId)
    return lock?.id === lockId && !!lock.platform === previewPitrEnabled(this.env) && capture === !lock.proofs && Date.now() > lock.startedAt
  }

  async captureLocalRecovery(userId: string, lockId: string) {
    const key = 'maintenance:' + userId
    const lock = this.#kv.get<LocalRecoveryLock>(key)
    if (!this.recoveryAvailable() || !lock || lock.id !== lockId || !!lock.platform !== previewPitrEnabled(this.env)) return false
    if (lock.proofs) return true
    const proofs = await this.inspectRecovery(userId, lockId, true).catch(() => null)
    if (!proofs || (lock.platform && proofs.some(p => !p.bookmark))) return false
    return this.ctx.storage.transactionSync(() => {
      const current = this.#kv.get<LocalRecoveryLock>(key)
      if (current?.id !== lockId) return false
      if (current.proofs) return true
      const recovery = new VisitorRecovery(this.ctx.storage)
      if (!recovery.verifyBaseline(userId, lock.generation, lock.startedAt)) return false
      if (!recovery.mayRecover(userId, lock.generation, proofs.map(point => point.objectId),
        new Map(proofs.map(point => [point.objectId, point.at])))) return false
      this.#kv.put(key, { ...current, proofs })
      return true
    })
  }

  async releaseLocalRecovery(userId: string, lockId: string) {
    const key = 'maintenance:' + userId
    const lock = this.#kv.get<LocalRecoveryLock>(key)
    if (!this.recoveryAvailable() || lock?.id !== lockId || !lock.proofs || !!lock.platform !== previewPitrEnabled(this.env) ||
        (lock.platform && !lock.restoringClean)) return false
    const actual = await this.inspectRecovery(userId, lockId, false).catch(() => null)
    if (!actual || actual.length !== lock.proofs.length || !actual.every((p, i) => sameProof(p, lock.proofs![i]))) return false
    return this.ctx.storage.transactionSync(() => {
      const current = this.#kv.get<LocalRecoveryLock>(key)
      const recovery = new VisitorRecovery(this.ctx.storage)
      if (current?.id !== lockId || !recovery.mayRecover(userId, lock.generation, lock.proofs!.map(point => point.objectId),
        new Map(actual.map(point => [point.objectId, point.at])))) return false
      this.#kv.delete(key)
      if (lock.platform) this.#kv.delete('preview-early:' + userId)
      return true
    })
  }

  async markPreviewEarly(userId: string, matterId: string): Promise<EarlyPoint | null> {
    if (!previewPitrEnabled(this.env) || !this.recoveryAvailable()) return null
    const before = this.visitorRecoveryState(userId)
    if (before.status !== 'open' || before.operation?.pending || before.generation === null) return null
    const matters = this.env.MATTERS as DurableObjectNamespace<MatterDO>
    const objectId = matters.idFromName(matterId).toString()
    const key = 'preview-early:' + userId
    const cached = this.#kv.get<EarlyPoint>(key)
    if (cached?.generation === before.generation) return cached.objectId === objectId ? cached : null
    const point = await matters.getByName(matterId).earlyPreviewPoint(userId, before.generation)
    if (!point || point.objectId !== objectId) return null
    return this.ctx.storage.transactionSync(() => {
      const state = this.visitorRecoveryState(userId)
      if (state.status !== 'open' || state.generation !== before.generation || state.operation?.pending) return null
      const existing = this.#kv.get<EarlyPoint>(key)
      if (existing?.generation === state.generation) return existing.objectId === objectId ? existing : null
      const early = { ...point, generation: before.generation! }
      this.#kv.put(key, early)
      return early
    })
  }

  previewCleanupPoint(userId: string) {
    if (!previewPitrEnabled(this.env)) return null
    const state = new VisitorRecovery(this.ctx.storage).state(userId)
    if (state.status !== 'open' || !state.operation || state.operation.pending) return null
    const record = this.#kv.get<{lastCompletedAt:number}>('boundary:'+userId)
    return record && {id:state.operation.id,at:record.lastCompletedAt}
  }

  previewManifest(userId: string, lockId: string) {
    if (!previewPitrEnabled(this.env) || !this.recoveryAvailable()) return null
    const lock = this.#kv.get<LocalRecoveryLock>('maintenance:' + userId)
    if (!lock?.platform || lock.id !== lockId || !lock.proofs) return null
    return { generation: lock.generation, objects: lock.proofs.map((p, i) => ({
      kind: i === 0 ? 'visitor' : 'matter', name: p.objectName, objectId: p.objectId, bookmark: p.bookmark, capturedAt: p.at,
    })) }
  }

  previewTarget(userId: string, lockId: string, objectId: string, stage?: RestoreStage): RestoreTarget | null {
    if (!previewPitrEnabled(this.env) || !this.recoveryAvailable()) return null
    return this.ctx.storage.transactionSync(() => {
      const key = 'maintenance:' + userId
      const lock = this.#kv.get<LocalRecoveryLock>(key)
      if (!lock?.platform || lock.id !== lockId) return null
      const state = this.visitorRecoveryState(userId)
      if (state.status !== 'isolated' || state.generation !== lock.generation || state.operation?.pending) return null
      const proof = lock.proofs?.find(p => p.objectId === objectId)
      if (!proof?.bookmark) return null
      const recorded = this.#kv.get<EarlyPoint>('preview-early:' + userId)
      const early = recorded?.objectId === objectId && recorded.generation < lock.generation &&
        recorded.bookmark < proof.bookmark ? recorded : undefined
      if (stage === 'early' && (!early || lock.restoringClean)) return null
      if (stage === 'clean' && !lock.restoringClean) this.#kv.put(key, { ...lock, restoringClean: true })
      return { proof, early }
    })
  }

  private recoveryAvailable() {
    return this.ctx.id.name === 'global' && recoveryEnabled(this.env) && !!this.env.VISITORS && !!this.env.MATTERS
  }

  private async inspectRecovery(userId: string, lockId: string, capture: boolean): Promise<RecoveryProof[] | null> {
    const visitor = (this.env.VISITORS as DurableObjectNamespace<VisitorDO>).getByName(userId)
    const inventory = await visitor.localRecoveryInventory(lockId, capture)
    if (!inventory) return null
    const matters = this.env.MATTERS as DurableObjectNamespace<MatterDO>
    const points = await Promise.all(inventory.matterIds.map(matterId => matters.getByName(matterId).localRecoveryPoint(userId, lockId, capture)))
    if (points.some(point => !point)) return null
    const proofs = [inventory.proof, ...points.filter(point => point !== null)]
    if (!previewPitrEnabled(this.env)) return proofs
    const names = [userId, ...inventory.matterIds]
    return proofs.map((proof, i) => ({ ...proof, objectName: names[i] }))
  }

  initVisitorBoundary(userId: string, nowMs: number): void {
    this.ensureInitialized()
    new VisitorRecovery(this.ctx.storage).initialize(userId, nowMs)
  }
}

// ===== 分位数与日期工具 =====

/** 线性插值分位数；空样本返回 null。 */
function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null
  const index = (sorted.length - 1) * p
  const lower = Math.floor(index)
  const upper = Math.ceil(index)
  if (lower === upper) return sorted[lower]
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (index - lower)
}

function isRunId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function hasPositiveUsage(usage: Usage | undefined): boolean {
  return usage !== undefined && Object.values(usage).some(value => value !== null && value > 0)
}

function mergeUsage(saved: Usage | undefined, incoming: Partial<Usage>): Usage {
  const usage = {
    inputTokens: mergeUsageCount(saved?.inputTokens, incoming.inputTokens),
    cachedInputTokens: mergeUsageCount(saved?.cachedInputTokens, incoming.cachedInputTokens),
    outputTokens: mergeUsageCount(saved?.outputTokens, incoming.outputTokens),
  }
  if (usage.inputTokens !== null && usage.cachedInputTokens !== null && usage.cachedInputTokens > usage.inputTokens) {
    throw new Error('metrics: cached input usage exceeds input usage')
  }
  return usage
}

function mergeUsageCount(saved: number | null | undefined, incoming: number | null | undefined): number | null {
  if (saved != null && !isNonNegativeInteger(saved)) throw new Error('metrics: invalid saved usage')
  if (incoming == null) return saved ?? null
  if (!isNonNegativeInteger(incoming) || (saved != null && saved !== incoming)) {
    throw new Error('metrics: invalid or conflicting usage')
  }
  return incoming
}

function beijingTimeAt(timestamp: number): Date {
  return new Date(timestamp + 8 * 3600 * 1000)
}

/** 取 Date 的 UTC 日期键 YYYYMMDD。 */
function dateKeyFrom(date: Date): string {
  return date.toISOString().slice(0, 10).replaceAll('-', '')
}

function subtractDays(yyyymmdd: string, n: number): string {
  const d = new Date(dateStrToUtcMs(yyyymmdd))
  d.setUTCDate(d.getUTCDate() - n)
  return d.toISOString().slice(0, 10).replace(/-/g, '')
}

function dateStrToUtcMs(yyyymmdd: string): number {
  return Date.parse(`${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6, 8)}T00:00:00Z`)
}

/** 北京日期 YYYYMMDD 对应的北京午夜 UTC 毫秒（UTC 00:00 − 8h）。 */
function beijingDateStartUtcMs(yyyymmdd: string): number {
  return dateStrToUtcMs(yyyymmdd) - 8 * 3600 * 1000
}
