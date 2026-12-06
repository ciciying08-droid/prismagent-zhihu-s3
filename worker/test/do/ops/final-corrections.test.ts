import { env } from 'cloudflare:workers'
import { evictDurableObject, runInDurableObject } from 'cloudflare:test'
import { expect, it, vi } from 'vitest'
import type { MetricsDO } from '../../../src/do/metrics'
import { VisitorRecovery } from '../../../src/ops/visitor-recovery'

const ns = (env as unknown as { METRICS: DurableObjectNamespace<MetricsDO> }).METRICS
const peak = Date.parse('2026-11-27T02:00:00Z')
const day = '20261127'
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`

function stub() {
  return ns.get(ns.idFromName(crypto.randomUUID()))
}

it.each([
  [{ outputTokens: 8 }], [{ inputTokens: 1500 }], [{ cachedInputTokens: 1500 }],
  [{ inputTokens: 40, cachedInputTokens: 0 }], [{ outputTokens: 2 }, { cachedInputTokens: 400 }],
])('分项已证明超预留则在保留占用的同时停发 (%j)', async (...reports) => {
  await runInDurableObject(stub(), (metrics, state) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(peak)
    try {
      state.storage.kv.put('daily_limit_micro_cny', 80)
      expect(metrics.reserve({ runId: 'first', inputBytes: 10, outputTokens: 1 }).reservedMicroCny).toBe(28)
      for (const report of reports) {
        expect(metrics.settle({ runId: 'first', ...report }).actualCostMicroCny).toBeNull()
      }
      expect(state.storage.kv.get('budget:overrun')).toBe(true)
      expect(state.storage.kv.get(`budget:${day}:reserved`)).toBe(28)
      expect(state.storage.kv.get('reserve:first')).toMatchObject({ usage: Object.assign({}, ...reports) })
      expect(metrics.reserve({ runId: 'next', inputBytes: 10, outputTokens: 1 }).granted).toBe(false)
    } finally { clock.mockRestore() }
  })
})

it('确认未收费和零费结算分别持久化，正用量拒绝释放，迟到的反证使账本待对账', async () => {
  const object = stub()
  await runInDurableObject(object, (metrics, state) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(peak)
    try {
      for (const runId of ['known', 'released', 'zero']) {
        expect(metrics.reserve({ runId, inputBytes: 100, outputTokens: 100 }).granted).toBe(true)
      }
      metrics.settle({ runId: 'known', outputTokens: 10 })
      expect(() => metrics.release('known')).toThrow(/conflict/)
      expect(metrics.getAdminMetrics().dayReservedCny).toBe(0.003)
      expect(metrics.settle({ runId: 'known', inputTokens: 0 }).actualCostMicroCny).toBe(80)
      expect(() => metrics.release('known')).toThrow(/conflict/)
      metrics.release('released')
      metrics.release('released')
      expect(metrics.settle({ runId: 'released', inputTokens: 0, outputTokens: 0 }).actualCostMicroCny).toBe(0)
      expect(metrics.settle({ runId: 'zero', inputTokens: 0, outputTokens: 0 }).actualCostMicroCny).toBe(0)
      metrics.release('zero')
      expect(state.storage.kv.get('settle:released')).toMatchObject({ state: 'released' })
      expect(state.storage.kv.get('settle:zero')).toMatchObject({ state: 'settled' })
    } finally { clock.mockRestore() }
  })
  await evictDurableObject(object)
  await runInDurableObject(object, (metrics, state) => {
    expect(metrics.settle({ runId: 'released', outputTokens: 1 }).actualCostMicroCny).toBeNull()
    expect(metrics.settle({ runId: 'released', outputTokens: 1 }).actualCostMicroCny).toBeNull()
    expect(() => metrics.release('released')).toThrow(/conflict/)
    expect(state.storage.kv.get('settle:released')).toMatchObject({ state: 'reconcile', evidence: { outputTokens: 1 } })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(peak)
    try {
      expect(metrics.reserve({ runId: 'next', inputBytes: 10, outputTokens: 1 }).granted).toBe(false)
      expect(metrics.getAdminMetrics(1, day).daySpentCny).toBe(0.00008)
    } finally { clock.mockRestore() }
  })
})

it('普通初始化不构成可信基线，全删墓碑优先于核验与重试', async () => {
  await runInDurableObject(stub(), (metrics, state) => {
    metrics.initVisitorBoundary('user', peak - 1000)
    const recovery = new VisitorRecovery(state.storage)
    const points = new Map([['visitor', peak]])
    expect(recovery.mayRecover('user', 0, ['visitor'], points)).toBe(false)
    expect(recovery.verifyBaseline('user', 0, peak - 1)).toBe(true)
    expect(recovery.mayRecover('user', 0, ['visitor'], points)).toBe(true)
    expect(recovery.begin('user', 'A', 0, true)).toBe(1)
    expect(recovery.begin('user', 'A', 0, false)).toBeNull()
    expect(recovery.begin('user', 'B', 1, false)).toBeNull()
    expect(recovery.verifyBaseline('user', 1, peak)).toBe(false)
    expect(recovery.complete('user', 'A', 1)).toBe(true)
    expect(recovery.begin('user', 'A', 0, true)).toBeNull()
    expect(recovery.verifyBaseline('user', 1, peak)).toBe(false)
    expect(recovery.mayRecover('user', 1, ['visitor'], points)).toBe(false)
  })
})

it('补报合并零与缺值，冲突可见，约束和自由文本会被拒绝', async () => {
  await runInDurableObject(stub(), (metrics, state) => {
    const row = { metricId: id(1), runId: id(2), callKind: 'A3', createdAt: peak, inputTokens: 0 } as const
    metrics.writeTurnMetric(row)
    expect(metrics.writeTurnMetric({ ...row, metricId: id(3), inputTokens: 4, outputTokens: 10, costMicroCny: 280, totalMs: 90 }))
      .toEqual({ conflicts: ['inputTokens'] })
    const group = metrics.getAdminMetrics(1, day).groups[0]
    expect(group).toMatchObject({ attempts: 1, totalP90Ms: 90, costSampleCount: 1, costCny: 0.00028, inputTokensSum: 0, outputTokensSum: 10 })
    for (const extra of [
      { chainStep: 'bogus' }, { modelName: 'synthetic upstream detail' }, { promptVersion: 'synthetic prompt' },
      { materialIdsJson: '["synthetic text"]' }, { matterId: 'synthetic text' }, { requestId: 'synthetic text' },
      { taskId: 'synthetic text' }, { runId: 'synthetic text' }, { metricId: 'synthetic text' },
      { materialIdsJson: JSON.stringify(Array(65).fill(id(4))) },
      { inputTokens: 1, cachedInputTokens: 2 }, { turnIndex: -1 }, { totalMs: -1 }, { outputTokens: Infinity },
    ]) expect(() => metrics.writeTurnMetric({ ...row, ...extra })).toThrow()
    expect(() => metrics.writeTurnMetric({ ...row, metricId: id(5), runId: id(6), callKind: 'A9' as 'A3' })).toThrow()
    expect(state.storage.sql.exec('SELECT COUNT(*) AS count FROM turn_metric').one().count).toBe(1)
  })
})

it('SQLite CHECK 违规直接返回错误，合法材料数组规范化后持久化', async () => {
  await runInDurableObject(stub(), (metrics, state) => {
    metrics.getMode()
    state.storage.sql.exec('ALTER TABLE turn_metric ADD COLUMN test_check TEXT CHECK (cost_micro_cny < 100)')
    const row = { metricId: id(1), callKind: 'A1', createdAt: peak, modelName: 'deepseek-flash',
      promptVersion: 'A1.v1', materialIdsJson: ` [ "${id(2)}" ] ` } as const
    expect(() => metrics.writeTurnMetric({ ...row, costMicroCny: 100 })).toThrow(/CHECK/)
    expect(metrics.writeTurnMetric({ ...row, costMicroCny: 10 })).toEqual({ conflicts: [] })
    expect(state.storage.sql.exec('SELECT model_name,prompt_version,material_ids_json FROM turn_metric').one())
      .toEqual({ model_name: 'deepseek-flash', prompt_version: 'A1.v1', material_ids_json: JSON.stringify([id(2)]) })
  })
})

it('遥测分次补报成不相容的缓存关系时，保留早到的已知值并报告冲突', async () => {
  const object = stub()
  const row = { metricId: id(1), callKind: 'A1', createdAt: peak } as const
  await object.writeTurnMetric({ ...row, cachedInputTokens: 5 })
  expect(await object.writeTurnMetric({ ...row, inputTokens: 4, outputTokens: 0 })).toEqual({ conflicts: ['inputTokens'] })
  expect(await object.writeTurnMetric({ ...row, inputTokens: 6 })).toEqual({ conflicts: [] })
  expect(await object.writeTurnMetric({ ...row, cachedInputTokens: 5, outputTokens: 0 })).toEqual({ conflicts: [] })
  await runInDurableObject(object, (_instance, state) => {
    expect(state.storage.sql.exec('SELECT input_tokens,cached_input_tokens,output_tokens FROM turn_metric').one())
      .toEqual({ input_tokens: 6, cached_input_tokens: 5, output_tokens: 0 })
  })
})

it('稳定时长事件按发生日去重，跨过 UTC 零点重报仍在原日，千秒为 128 GB·s', async () => {
  const object = stub()
  const happenedAt = Date.parse('2026-11-27T23:59:59Z')
  await runInDurableObject(object, metrics => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(happenedAt)
    try {
      metrics.addDoSeconds(id(1), happenedAt, 1000)
      expect(metrics.getAdminMetrics().estimatedDoGbSeconds).toBe(128)
      metrics.addDoSeconds(id(2), happenedAt, 1000)
      expect(metrics.getAdminMetrics().estimatedDoGbSeconds).toBe(256)
    } finally { clock.mockRestore() }
  })
  await evictDurableObject(object)
  await runInDurableObject(object, metrics => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(happenedAt + 1001)
    try {
      metrics.addDoSeconds(id(1), happenedAt, 1000)
      metrics.addDoSeconds(id(4), happenedAt, 1000)
      expect(() => metrics.addDoSeconds(id(1), happenedAt + 1000, 1000)).toThrow(/conflict/)
      expect(() => metrics.addDoSeconds(id(3), NaN, 1000)).toThrow()
      expect(metrics.getAdminMetrics().estimatedDoGbSeconds).toBe(0)
      clock.mockReturnValue(happenedAt)
      expect(metrics.getAdminMetrics().estimatedDoGbSeconds).toBe(384)
    } finally { clock.mockRestore() }
  })
})
