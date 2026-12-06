import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { expect, it, vi } from 'vitest'
import type { MetricsDO } from '../../../src/do/metrics'
import { VisitorRecovery } from '../../../src/ops/visitor-recovery'

const ns = (env as unknown as { METRICS: DurableObjectNamespace<MetricsDO> }).METRICS
const day = '20261127'
const now = Date.parse('2026-11-27T02:00:00Z')
const quote = { runId: 'r', inputBytes: 1000, outputTokens: 100 }
const spentKey = `budget:${day}:settled`
const heldKey = `budget:${day}:reserved`

it.each(['reserve', 'settle', 'release', 'all-data', 'partial-overrun', 'duration'] as const)(
  '最后一次写入故障时回滚已处理的数据 (%s)',
  async operation => {
    const stub = ns.get(ns.idFromName(crypto.randomUUID()))
    await runInDurableObject(stub, (metrics, state) => {
      const kv = state.storage.kv
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
      const recovery = new VisitorRecovery(state.storage)
      const durationId = '00000000-0000-7000-8000-000000000001'
      const held = operation === 'settle' || operation === 'release' || operation === 'partial-overrun'
      try {
        metrics.getMode()
        if (operation === 'all-data') {
          metrics.initVisitorBoundary('visitor', now - 1000)
          expect(recovery.begin('visitor', 'cleanup', 0, true)).toBe(1)
        }
        if (held) expect(metrics.reserve(quote).granted).toBe(true)

        const faults = {
          reserve: heldKey,
          settle: 'settle:r',
          release: 'settle:r',
          'all-data': 'boundary:visitor',
          'partial-overrun': 'budget:overrun',
          duration: `do-duration:${durationId}`,
        }
        const actions = {
          reserve: () => metrics.reserve(quote),
          settle: () => metrics.settle({ runId: 'r', inputTokens: 100, cachedInputTokens: 0, outputTokens: 10 }),
          release: () => metrics.release('r'),
          'all-data': () => recovery.complete('visitor', 'cleanup', 1),
          'partial-overrun': () => metrics.settle({ runId: 'r', outputTokens: 1000 }),
          duration: () => metrics.addDoSeconds(durationId, now, 1000),
        }
        const prototype = Object.getPrototypeOf(kv)
        const realPut = prototype.put
        const put = vi.spyOn(prototype, 'put').mockImplementation(function (this: unknown, ...args: unknown[]) {
          if (args[0] === faults[operation]) throw new Error('synthetic last-write failure')
          return Reflect.apply(realPut, this, args)
        })
        try {
          expect(actions[operation]).toThrow('synthetic last-write failure')
        } finally {
          put.mockRestore()
        }

        expect(state.storage.sql.exec('SELECT count(*) AS n FROM deleted_visitor').one().n).toBe(0)
        if (operation === 'all-data') expect(kv.get('boundary:visitor')).toMatchObject({ operation: { pending: true } })
        expect(kv.get(heldKey) ?? 0).toBe(held ? 2800 : 0)
        expect(kv.get(spentKey) ?? 0).toBe(0)
        expect(kv.get('settle:r')).toBeUndefined()
        expect(kv.get('budget:overrun')).toBeUndefined()
        expect(kv.get<{ usage?: unknown }>('reserve:r')?.usage).toBeUndefined()
        if (operation === 'reserve') expect(kv.get('reserve:r')).toBeUndefined()
        expect(kv.get(`do-seconds:${day}`)).toBeUndefined()
      } finally {
        clock.mockRestore()
      }
    })
  },
)
