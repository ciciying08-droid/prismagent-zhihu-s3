import { env } from 'cloudflare:workers'
import { evictDurableObject, runInDurableObject } from 'cloudflare:test'
import { describe, expect, it, vi } from 'vitest'
import { MetricsDO, type ReserveParams } from '../../../src/do/metrics'

const namespace = (env as unknown as { METRICS: DurableObjectNamespace<MetricsDO> }).METRICS
const PEAK = Date.parse('2026-11-27T02:00:00Z')
const DATE = '20261127'
const uuid = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`

function stub() {
  return namespace.get(namespace.idFromName(`at05-${crypto.randomUUID()}`))
}

function at<T>(id: ReturnType<typeof stub>, now: number, action: (instance: MetricsDO) => T) {
  return runInDurableObject(id, instance => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try { return action(instance) } finally { clock.mockRestore() }
  })
}

function quote(runId: string, inputBytes = 1000, outputTokens = 100) {
  return { runId, inputBytes, outputTokens }
}

function usage(runId: string, inputTokens = 100, cachedInputTokens = 0, outputTokens = 10) {
  return { runId, inputTokens, cachedInputTokens, outputTokens }
}

function setLimit(id: ReturnType<typeof stub>, limit: number, settled?: number) {
  return runInDurableObject(id, (_instance, state) => {
    state.storage.kv.put('daily_limit_micro_cny', limit)
    if (settled !== undefined) {
      state.storage.kv.put(`budget:${DATE}:settled`, settled)
    }
  })
}

describe('预算预留与结算', () => {
  it.each([[25_500, 75_000, 4], [30_000, 84_000, 3]])(
    '四个 A3 并发报价，输入上界 %i 时各占 %i 微元并放行 %i 次',
    async (input, amount, grants) => {
      const id = stub()
      await setLimit(id, 300_000)
      const results = await Promise.all(['a', 'b', 'c', 'd'].map(runId => at(id, PEAK, instance => instance.reserve(quote(runId, input, 3000)))))
      expect(results.filter(result => result.granted).map(result => result.reservedMicroCny))
        .toEqual(Array(grants).fill(amount))
      expect(results.filter(result => result.reason === 'budget_exhausted')).toHaveLength(4 - grants)
    },
  )

  it('9.97 元已结算后，并发的两次 0.02 元报价最多放行一次', async () => {
    const id = stub()
    await setLimit(id, 10_000_000, 9_970_000)
    const results = await Promise.all(['first', 'second'].map(runId => at(id, PEAK, instance => instance.reserve(quote(runId, 10_000, 0)))))
    expect(results.filter(result => result.granted)).toHaveLength(1)
    expect(results.filter(result => result.reason === 'budget_exhausted')).toHaveLength(1)
  })

  it('同 run 并发重报仅获一次许可，变更报价被拒', async () => {
    const id = stub()
    const results = await Promise.all(Array.from({ length: 4 }, () => at(id, PEAK, instance => instance.reserve(quote('dup')))))
    expect(results.filter(result => result.granted)).toHaveLength(1)
    expect(results.map(result => result.reservedMicroCny)).toEqual(Array(4).fill(2800))
    expect(await at(id, PEAK, instance => instance.reserve(quote('dup', 2000)))).toMatchObject({ granted: false, reason: 'duplicate_params_mismatch' })
  })

  it('fake、replay 及伪造日期都不能绕过付费预算', async () => {
    const id = stub()
    const legacyQuote: ReserveParams & { reserveDate: string } = { ...quote('forged'), reserveDate: '20261126' }
    await setLimit(id, 2800)
    expect(await at(id, PEAK, instance => instance.reserve(quote('paid'))))
      .toEqual({ granted: true, reservedMicroCny: 2800 })
    await id.switchMode('replay')
    expect(await at(id, PEAK, instance => instance.reserve(quote('replay'))))
      .toMatchObject({ granted: false, reason: 'budget_exhausted' })
    await id.switchMode('live')
    expect(await at(id, PEAK, instance => instance.reserve(legacyQuote)))
      .toMatchObject({ granted: false, reason: 'budget_exhausted' })
    expect(await id.getAdminMetrics(1, DATE)).toMatchObject({ dayReservedCny: 0.0028, dayAvailableCny: 0 })
  })

  it('峰时缓存 1000 token 收 40 微元，结算扣减占用且回执幂等', async () => {
    const id = stub()
    await at(id, PEAK, instance => instance.reserve(quote('peak')))
    const afterPeak = Date.parse('2026-11-27T04:00:01Z')
    expect(await at(id, afterPeak, instance => instance.settle(usage('peak', 1000, 1000, 0))))
      .toEqual({ actualCostMicroCny: 40, releasedMicroCny: 2760 })
    expect(await id.settle(usage('peak', 1000, 1000, 0)))
      .toEqual({ actualCostMicroCny: 40, releasedMicroCny: 2760 })
    expect(await id.getAdminMetrics(1, DATE))
      .toMatchObject({ daySpentCny: 0.00004, dayReservedCny: 0, dayAvailableCny: 9.99996 })
  })

  it.each([
    ['2026-11-27T00:59:59Z', 141],
    ['2026-11-27T01:00:00Z', 281],
    ['2026-11-27T04:00:00Z', 141],
    ['2026-11-27T06:00:00Z', 281],
    ['2026-11-27T10:00:00Z', 141],
    ['2026-11-28T02:00:00Z', 141],
    ['2026-10-01T02:00:00Z', 141],
    ['2026-10-10T02:00:00Z', 141],
    ['2027-01-01T02:00:00Z', 141],
    ['2027-06-09T02:00:00Z', 141],
    ['2027-09-15T07:00:00Z', 141],
    ['2027-09-16T07:00:00Z', 281],
  ])('按预约时适用的北京时间价表结算 %s', async (when, amount) => {
    const id = stub()
    expect(await at(id, Date.parse(when), instance => instance.reserve(quote('rate'))))
      .toMatchObject({ reservedMicroCny: 2800 })
    expect(await at(id, PEAK, instance => instance.settle(usage('rate', 101, 1, 10)))).toMatchObject({ actualCostMicroCny: amount })
  })

  it('跨北京午夜结回预留日，计价依据随预留保存', async () => {
    const id = stub()
    const before = Date.parse('2026-11-27T15:59:59Z')
    const after = Date.parse('2026-11-28T02:00:00Z')
    await at(id, before, instance => instance.reserve(quote('cross')))
    expect(await at(id, after, instance => instance.settle(usage('cross')))).toMatchObject({ actualCostMicroCny: 140 })
    expect(await id.getAdminMetrics(1, DATE)).toMatchObject({ daySpentCny: 0.00014, dayReservedCny: 0 })
    expect(await id.getAdminMetrics(1, '20261128')).toMatchObject({ daySpentCny: 0, dayReservedCny: 0 })
    await runInDurableObject(id, (_instance, state) => {
      expect(state.storage.kv.get('reserve:cross')).toMatchObject({
        reserveDate: DATE, reservedAt: before, priceVersion: 'deepseek-flash-2026-11-26', pricePeriod: 'offPeak',
      })
    })
  })

  it('缺失、null 和分项缺失保留占用，已知数字可分次补齐', async () => {
    const id = stub()
    await at(id, PEAK, instance => instance.reserve(quote('partial')))
    const pending = { actualCostMicroCny: null, releasedMicroCny: 0 }
    expect(await id.settle({ runId: 'partial' })).toEqual(pending)
    expect(await id.settle({ runId: 'partial', inputTokens: null, outputTokens: null })).toEqual(pending)
    expect(await id.settle({ runId: 'partial', outputTokens: 10 })).toEqual(pending)
    expect(await id.settle({ runId: 'partial', inputTokens: 100 })).toEqual(pending)
    expect(await id.getAdminMetrics(1, DATE)).toMatchObject({ dayReservedCny: 0.0028, daySpentCny: 0 })
    await runInDurableObject(id, (_instance, state) => {
      expect(state.storage.kv.get('reserve:partial')).toMatchObject({
        usage: { inputTokens: 100, cachedInputTokens: null, outputTokens: 10 },
      })
    })
    await at(id, PEAK, instance => { expect(() => instance.settle({ runId: 'partial', inputTokens: 101 })).toThrow() })
    expect(await id.settle({ runId: 'partial', cachedInputTokens: 0 }))
      .toEqual({ actualCostMicroCny: 280, releasedMicroCny: 2520 })
  })

  it('上游明确的双零以零结算，同时保留其它运行的占用', async () => {
    const id = stub()
    await at(id, PEAK, instance => {
      instance.reserve(quote('zero'))
      instance.reserve(quote('other'))
    })
    expect(await id.settle({ runId: 'zero', inputTokens: 0, outputTokens: 0 }))
      .toEqual({ actualCostMicroCny: 0, releasedMicroCny: 2800 })
    await id.release('zero')
    await runInDurableObject(id, (_instance, state) => {
      expect(state.storage.kv.get('reserve:zero')).toMatchObject({
        usage: { inputTokens: 0, cachedInputTokens: null, outputTokens: 0 },
      })
    })
    expect(await id.getAdminMetrics(1, DATE)).toMatchObject({ daySpentCny: 0, dayReservedCny: 0.0028 })
  })

  it('未收费释放可重试，后续的其他预留不受影响', async () => {
    const id = stub()
    await at(id, PEAK, instance => {
      instance.reserve(quote('lost'))
      instance.reserve(quote('active'))
    })
    await id.release('lost')
    await id.release('lost')
    expect(await id.getAdminMetrics(1, DATE)).toMatchObject({ daySpentCny: 0, dayReservedCny: 0.0028 })
    expect(await id.settle(usage('lost', 0, 0, 0))).toEqual({ actualCostMicroCny: 0, releasedMicroCny: 2800 })
  })

  it('实费高于预留时保留实际金额并跨日期与模式阻断新申请', async () => {
    const id = stub()
    await at(id, PEAK, instance => instance.reserve(quote('over', 10, 1)))
    expect(await id.settle(usage('over', 1000, 0, 0))).toEqual({ actualCostMicroCny: 2000, releasedMicroCny: 0 })
    expect(await id.getAdminMetrics(1, DATE)).toMatchObject({ daySpentCny: 0.002, dayReservedCny: 0 })
    await id.switchMode('replay')
    expect(await at(id, PEAK + 86_400_000, instance => instance.reserve(quote('after'))))
      .toMatchObject({ granted: false, reason: 'budget_exhausted' })
  })

  it('负数、小数、超安全整数或非有限报价和用量不进账', async () => {
    const id = stub()
    for (const value of [-1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(await at(id, PEAK, instance => instance.reserve(quote('invalid', value)))).toMatchObject({ granted: false })
      expect(await at(id, PEAK, instance => instance.reserve(quote('invalid', 1, value)))).toMatchObject({ granted: false })
    }
    expect(await at(id, PEAK, instance => instance.reserve(quote('invalid', Number.MAX_SAFE_INTEGER)))).toMatchObject({ granted: false })
    await at(id, PEAK, instance => instance.reserve(quote('invalid')))
    await at(id, PEAK, instance => {
      for (const value of [-1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
        expect(() => instance.settle(usage('invalid', value))).toThrow()
        expect(() => instance.settle(usage('invalid', 100, value))).toThrow()
        expect(() => instance.settle(usage('invalid', 100, 0, value))).toThrow()
      }
      expect(() => instance.settle(usage('invalid', 100, 101))).toThrow()
    })
    expect(await id.getAdminMetrics(1, DATE)).toMatchObject({ daySpentCny: 0, dayReservedCny: 0.0028 })
  })

  it('累计实费超安全范围时保留预留并阻断，而损坏限额或账本拒绝放行', async () => {
    const id = stub()
    await at(id, PEAK, instance => instance.reserve(quote('overflow')))
    await runInDurableObject(id, (_instance, state) => {
      state.storage.kv.put(`budget:${DATE}:settled`, Number.MAX_SAFE_INTEGER - 1)
    })
    expect(await id.settle(usage('overflow'))).toEqual({ actualCostMicroCny: null, releasedMicroCny: 0 })
    expect(await id.getAdminMetrics(1, DATE)).toMatchObject({ dayReservedCny: 0.0028 })
    expect(await at(id, PEAK, instance => instance.reserve(quote('blocked')))).toMatchObject({ granted: false })

    const invalid = stub()
    for (const limit of [-1, Infinity, NaN, 1.5]) {
      await setLimit(invalid, limit)
      expect(await at(invalid, PEAK, instance => instance.reserve(quote('bad-limit')))).toMatchObject({ granted: false })
    }
    await setLimit(invalid, 300_000)
    await runInDurableObject(invalid, (_instance, state) => state.storage.kv.put(`budget:${DATE}:reserved`, -1))
    expect(await at(invalid, PEAK, instance => instance.reserve(quote('bad-balance'))))
      .toMatchObject({ granted: false })
  })

  it('非法环境限额阻止申请，有效小数 CNY 精确换算为整数微元', async () => {
    const id = stub()
    await runInDurableObject(id, (_instance, state) => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(PEAK)
      try {
        for (const value of ['-1', 'Infinity', 'NaN', '1x', '1.0000001', '9007199254.740992']) {
          const instance = new MetricsDO(state, { DAILY_BUDGET_CNY: value })
          expect(instance.reserve(quote('invalid-env'))).toMatchObject({ granted: false, reason: 'budget_exhausted' })
          expect(() => instance.getAdminMetrics()).toThrow('invalid budget ledger')
        }
        const valid = new MetricsDO(state, { DAILY_BUDGET_CNY: '0.0028' })
        expect(valid.reserve(quote('valid-env'))).toEqual({ granted: true, reservedMicroCny: 2800 })
        expect(valid.getAdminMetrics().dayAvailableCny).toBe(0)
      } finally { clock.mockRestore() }
    })
  })

  it.each(['2026-01-04', '2026-02-14', '2026-02-28', '2026-05-09', '2026-09-20', '2026-10-10',
    '2027-01-31', '2027-02-14', '2027-05-08', '2027-09-26', '2027-10-09'])(
    '调休周末 %s 在两个候选窗口均以闲价结算',
    async date => {
      const id = stub()
      for (const hour of ['02', '07']) {
        const timestamp = Date.parse(`${date}T${hour}:00:00Z`)
        await at(id, timestamp, instance => {
          expect(instance.reserve(quote(hour)).granted).toBe(true)
          expect(instance.settle(usage(hour, 101, 1, 10)).actualCostMicroCny).toBe(141)
        })
      }
    },
  )

  it('日历外仅拒绝可能的峰时，明确是报价无效，周末及窗口外仍用闲价', async () => {
    const id = stub()
    expect(await at(id, Date.parse('2028-01-04T02:00:00Z'), instance => instance.reserve(quote('unresolved'))))
      .toEqual({ granted: false, reservedMicroCny: 0, reason: 'invalid_quote' })
    for (const [runId, timestamp] of [['weekend', '2028-01-01T02:00:00Z'], ['off-peak', '2028-01-04T12:00:00Z']]) {
      await at(id, Date.parse(timestamp), instance => {
        expect(instance.reserve(quote(runId)).granted).toBe(true)
        expect(instance.settle(usage(runId, 101, 1, 10)).actualCostMicroCny).toBe(141)
      })
    }
  })

  it.each(['missing', 'unknown'])('新账本中的价表依据损坏时保留占用 (%s)', async mode => {
    const id = stub()
    await at(id, PEAK, instance => instance.reserve(quote('version')))
    await runInDurableObject(id, (instance, state) => {
      const stored = state.storage.kv.get<object>('reserve:version')
      state.storage.kv.put('reserve:version', { ...stored, priceVersion: mode === 'missing' ? undefined : 'unknown-test-table' })
      expect(instance.settle(usage('version')).actualCostMicroCny).toBeNull()
      expect(state.storage.kv.get(`budget:${DATE}:reserved`)).toBe(2800)
      expect(state.storage.kv.get('reserve:version')).toMatchObject({ usage: { inputTokens: 100 } })
    })
  })

  it('新账本的损坏终态金额不会回传，原始回执留存并停发', async () => {
    const id = stub()
    await at(id, PEAK, instance => instance.reserve(quote('receipt')))
    await runInDurableObject(id, (instance, state) => {
      const corrupt = { state: 'settled', actualCostMicroCny: NaN, releasedMicroCny: 0 }
      state.storage.kv.put('settle:receipt', corrupt)
      expect(instance.settle(usage('receipt')).actualCostMicroCny).toBeNull()
      expect(state.storage.kv.get('settle:receipt')).toEqual(corrupt)
      expect(state.storage.kv.get('budget:overrun')).toBe(true)
    })
  })

  it('占用累计小于该 run 预留时，结算与释放均不得扣成负数', async () => {
    const id = stub()
    await at(id, PEAK, instance => instance.reserve(quote('small')))
    await runInDurableObject(id, (instance, state) => {
      state.storage.kv.put(`budget:${DATE}:reserved`, 100)
      expect(() => instance.release('small')).toThrow('invalid reserved balance')
      expect(instance.settle(usage('small')).actualCostMicroCny).toBeNull()
      expect(state.storage.kv.get('budget:overrun')).toBe(true)
      expect(state.storage.kv.get(`budget:${DATE}:reserved`)).toBe(100)
      expect(state.storage.kv.get(`budget:${DATE}:settled`)).toBeUndefined()
    })
  })
})

describe('指标汇总', () => {
  it('次数、错误和延迟统一按北京日半开区间，DO 时长按 UTC 日', async () => {
    const id = stub()
    const start = Date.parse('2026-11-27T16:00:00Z')
    for (const [sample, createdAt, errorCode, totalMs] of [
      [1, start - 1, undefined, 9000], [2, start, 'UPSTREAM_TIMEOUT', 10],
      [3, start + 600_000, undefined, 110], [4, start + 86_400_000, undefined, 9000],
    ] as const) {
      await id.writeTurnMetric({ metricId: uuid(sample), callKind: 'A1', createdAt, errorCode,
        firstVisibleMs: totalMs, totalMs, costMicroCny: 200 })
    }
    const afterUtc = Date.parse('2026-11-28T00:00:00Z')
    await at(id, afterUtc, instance => {
      instance.addDoSeconds(uuid(5), start, 80)
      instance.addDoSeconds(uuid(6), afterUtc, 160)
    })
    const beforeUtcMidnight = await at(id, start + 600_000, instance => instance.getAdminMetrics(1))
    expect(beforeUtcMidnight.estimatedDoGbSeconds).toBe(10)
    expect(beforeUtcMidnight.groups).toMatchObject([{
      date: '20261128', callKind: 'A1', attempts: 2, successes: 1, successRate: 0.5,
      firstVisibleP50Ms: 60, firstVisibleP90Ms: 100, totalP50Ms: 60, totalP90Ms: 100,
      costCny: 0.0004, costSampleCount: 2,
      errorCounts: { UPSTREAM_TIMEOUT: 1 },
    }])
    const afterUtcMidnight = await at(id, Date.parse('2026-11-28T00:00:00Z'), instance => instance.getAdminMetrics(2))
    expect(afterUtcMidnight.estimatedDoGbSeconds).toBe(20)
    expect(afterUtcMidnight.groups.map(group => [group.date, group.attempts])).toEqual([['20261128', 2], ['20261127', 1]])
  })

  it('同一 run 换采样编号也只记一次，缺值和显式零分别落库', async () => {
    const id = stub()
    const row = { metricId: uuid(1), runId: uuid(10), callKind: 'A1', createdAt: PEAK, inputTokens: 0 } as const
    await id.writeTurnMetric(row)
    await Promise.all([2, 3].map(sample => id.writeTurnMetric({ ...row, metricId: uuid(sample), inputTokens: 66 })))
    await id.writeTurnMetric({ ...row, runId: uuid(11), metricId: uuid(4) })
    expect((await id.getAdminMetrics(1, DATE)).groups)
      .toMatchObject([{ attempts: 2, inputTokensSum: 0, totalP90Ms: null, costCny: null, costSampleCount: 0 }])
    await runInDurableObject(id, (_instance, state) => {
      expect(state.storage.sql.exec('SELECT input_tokens, output_tokens, cost_micro_cny FROM turn_metric ORDER BY metric_id').toArray())
        .toEqual(Array(2).fill({ input_tokens: 0, output_tokens: null, cost_micro_cny: null }))
    })
  })

  it('v1 库的重复指标经有序迁移合并已知数字，重开不重复迁移', async () => {
    const id = stub()
    await id.getAdminMetrics()
    await runInDurableObject(id, (_instance, state) => {
      const sql = state.storage.sql
      sql.exec('DROP INDEX uq_turn_metric_run')
      sql.exec('ALTER TABLE turn_metric DROP COLUMN issue_codes')
      sql.exec('DELETE FROM schema_migration WHERE version >= 2')
      sql.exec(`INSERT INTO turn_metric
        (metric_id, run_id, call_kind, created_at, input_tokens, output_tokens, total_ms, cost_micro_cny, model_name, error_code)
        VALUES (?, ?, 'A1', ?, 0, NULL, NULL, NULL, 'free text', 'free text'),
          (?, ?, 'A1', ?, 22, 10, 90, 280, NULL, NULL)`, uuid(1), uuid(10), PEAK, uuid(2), uuid(10), PEAK)
    })
    await evictDurableObject(id)
    expect((await id.getAdminMetrics(1, DATE)).groups).toMatchObject([{ attempts: 1, inputTokensSum: 0, outputTokensSum: 10, totalP90Ms: 90, costCny: 0.00028 }])
    await evictDurableObject(id)
    await id.getAdminMetrics()
    await runInDurableObject(id, (_instance, state) => {
      expect(state.storage.sql.exec('SELECT version, name FROM schema_migration ORDER BY version').toArray()).toEqual([
        { version: 1, name: '0001_init' }, { version: 2, name: '0002_unique_metric_run' },
        { version: 3, name: '0003_metric_issue_codes' },
      ])
      expect(state.storage.sql.exec('SELECT model_name,error_code FROM turn_metric').one())
        .toEqual({ model_name: null, error_code: 'INTERNAL_ERROR' })
      expect(() => state.storage.sql.exec(`INSERT INTO turn_metric (metric_id,run_id,call_kind,created_at)
        VALUES (?, ?, 'A1', ?)`, uuid(3), uuid(10), PEAK)).toThrow(/UNIQUE/)
    })
  })

  it('v2 指标库升级保留原行，重开只登记一次，并过滤问题路径中的自由文本', async () => {
    const id = stub()
    const row = { metricId: uuid(1), runId: uuid(10), callKind: 'A1', createdAt: PEAK, outputTokens: 250 } as const
    await id.writeTurnMetric(row)
    await runInDurableObject(id, (_, state) => {
      state.storage.sql.exec('ALTER TABLE turn_metric DROP COLUMN issue_codes')
      state.storage.sql.exec('DELETE FROM schema_migration WHERE version = 3')
    })
    await evictDurableObject(id)
    await id.getAdminMetrics()
    await runInDurableObject(id, (_, state) => {
      expect(state.storage.sql.exec('SELECT issue_codes,output_tokens FROM turn_metric WHERE run_id=?', row.runId).one())
        .toEqual({ issue_codes: null, output_tokens: 250 })
    })
    await id.writeTurnMetric({ ...row, issueCodes: 'slot_updates[1].quote:not_verbatim,/用户原话:additionalProperties,私人信息:任意代码' })
    await evictDurableObject(id)
    await id.getAdminMetrics()
    await runInDurableObject(id, (_, state) => {
      expect(state.storage.sql.exec('SELECT issue_codes,output_tokens FROM turn_metric').toArray())
        .toEqual([{ issue_codes: 'slot_updates.quote:not_verbatim,output:additionalProperties', output_tokens: 250 }])
      expect(state.storage.sql.exec('SELECT version FROM schema_migration WHERE version=3').toArray()).toEqual([{ version: 3 }])
    })
  })

  it('迁移失败时重复行清理与版本登记都回滚', async () => {
    const id = stub()
    await id.getAdminMetrics()
    await runInDurableObject(id, (_instance, state) => {
      const sql = state.storage.sql
      sql.exec('DROP INDEX uq_turn_metric_run')
      sql.exec('ALTER TABLE turn_metric DROP COLUMN issue_codes')
      sql.exec('DELETE FROM schema_migration WHERE version >= 2')
      sql.exec(`INSERT INTO turn_metric (metric_id, run_id, call_kind, created_at)
        VALUES (?, ?, 'A1', ?), (?, ?, 'A1', ?)`, uuid(1), uuid(10), PEAK, uuid(2), uuid(10), PEAK)
      sql.exec(`CREATE TRIGGER abort_migration BEFORE INSERT ON schema_migration
        WHEN NEW.version = 2 BEGIN SELECT RAISE(ABORT, 'test migration rollback'); END`)
    })
    await evictDurableObject(id)
    await runInDurableObject(id, (instance, state) => {
      for (const action of [
        () => instance.getAdminMetrics(), () => instance.switchMode('replay'), () => instance.getMode(),
        () => instance.updateZhihuQuota(20), () => instance.addDoSeconds(uuid(5), PEAK, 100),
        () => instance.initVisitorBoundary('new', PEAK), () => instance.reserve(quote('x')),
        () => instance.settle(usage('x')), () => instance.release('x'),
        () => instance.writeTurnMetric({ metricId: uuid(5), callKind: 'A1', createdAt: PEAK }),
      ]) expect(action).toThrow('test migration rollback')
      expect(state.storage.kv.get('mode')).toBeUndefined()
      expect(state.storage.kv.get('zhihu:quota')).toBeUndefined()
      expect(state.storage.kv.get('do-seconds:20261127')).toBeUndefined()
      expect(state.storage.sql.exec('SELECT COUNT(*) AS count FROM turn_metric').one().count).toBe(2)
      expect(state.storage.sql.exec('SELECT MAX(version) AS version FROM schema_migration').one().version).toBe(1)
      state.storage.sql.exec('DROP TRIGGER abort_migration')
    })
    expect((await id.getAdminMetrics(1, DATE)).groups).toMatchObject([{ attempts: 1 }])
  })

  it('内部汇总 RPC 的上限也是七个北京日', async () => {
    const id = stub()
    await id.writeTurnMetric({ metricId: uuid(1), callKind: 'A1', createdAt: PEAK - 7 * 86_400_000 })
    await id.writeTurnMetric({ metricId: uuid(2), callKind: 'A1', createdAt: PEAK - 6 * 86_400_000 })
    expect((await id.getAdminMetrics(99, DATE)).groups.map(group => group.date)).toEqual(['20261121'])
  })

  it('上游任意错误文本不能进入 SQLite 或运维响应，通过共享白名单归类', async () => {
    const id = stub()
    await id.writeTurnMetric({ metricId: uuid(1), callKind: 'A1', createdAt: PEAK, errorCode: 'synthetic upstream detail' })
    await id.writeTurnMetric({ metricId: uuid(2), callKind: 'A1', createdAt: PEAK, errorCode: 'UPSTREAM_TIMEOUT' })
    await runInDurableObject(id, (_instance, state) => {
      state.storage.sql.exec("UPDATE turn_metric SET error_code = 'legacy text' WHERE metric_id = ?", uuid(2))
      expect(state.storage.sql.exec("SELECT error_code FROM turn_metric WHERE metric_id = ?", uuid(1)).one().error_code)
        .toBe('INTERNAL_ERROR')
    })
    await id.writeTurnMetric({ metricId: uuid(3), callKind: 'A1', createdAt: PEAK, errorCode: 'UPSTREAM_TIMEOUT' })
    expect((await id.getAdminMetrics(1, DATE)).groups)
      .toMatchObject([{ attempts: 3, successes: 0, errorCounts: { INTERNAL_ERROR: 2, UPSTREAM_TIMEOUT: 1 } }])
  })
})
