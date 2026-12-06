import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { describe, expect, it, vi } from 'vitest'
import type { MetricsDO } from '../../../src/do/metrics'
import { VisitorRecovery } from '../../../src/ops/visitor-recovery'

const ns = (env as unknown as { METRICS: DurableObjectNamespace<MetricsDO> }).METRICS
const now = Date.parse('2026-11-27T02:00:00Z')
const objects = ['visitor', 'matter-preserved']

function stub() {
  return ns.get(ns.idFromName(`at05-recovery-${crypto.randomUUID()}`))
}

function withRecovery<T>(id: ReturnType<typeof stub>, action: (recovery: VisitorRecovery) => T, clock = now) {
  return runInDurableObject(id, (_instance, state) => {
    const date = vi.spyOn(Date, 'now').mockReturnValue(clock)
    try { return action(new VisitorRecovery(state.storage)) } finally { date.mockRestore() }
  })
}

function points(visitor: number, matter = visitor) {
  return new Map([['visitor', visitor], ['matter-preserved', matter]])
}

describe('访客恢复界限', () => {
  it('同访客操作串行，同一操作重试复用代次，迟到回报无法覆盖新完成界限', async () => {
    const id = stub()
    await id.initVisitorBoundary('user', now - 100)
    expect(await withRecovery(id, recovery => recovery.verifyBaseline('user', 0, now - 10))).toBe(true)
    const start = (operationId: string) => withRecovery(id, recovery => recovery.begin('user', operationId, 0, false))
    const starts = await Promise.all([start('A'), start('B')])
    expect(starts.filter(generation => generation === 1)).toHaveLength(1)
    expect(starts.filter(generation => generation === null)).toHaveLength(1)
    const first = starts[0] === 1 ? 'A' : 'B'
    const second = first === 'A' ? 'B' : 'A'
    expect(await start(first)).toBe(1)
    await withRecovery(id, recovery => {
      expect(recovery.mayRecover('user', 1, objects, points(now))).toBe(false)
      expect(recovery.complete('user', first, 0)).toBe(false)
      expect(recovery.complete('user', first, 1)).toBe(true)
      expect(recovery.complete('user', first, 1)).toBe(true)
      expect(recovery.begin('user', first, 1, false)).toBeNull()
      expect(recovery.begin('user', second, 1, false)).toBe(2)
      expect(recovery.complete('user', first, 1)).toBe(false)
      expect(recovery.mayRecover('user', 2, objects, points(now))).toBe(false)
      expect(recovery.complete('user', second, 2)).toBe(true)
    })
    await withRecovery(id, recovery => {
      expect(recovery.begin('user', first, 0, false)).toBeNull()
      expect(recovery.complete('user', first, 1)).toBe(false)
      expect(recovery.mayRecover('user', 1, objects, points(now + 1))).toBe(false)
      expect(recovery.mayRecover('user', 2, objects, points(now + 1))).toBe(true)
    }, now + 10)
  })

  it('恢复检查需要当前代次和每个对象的实际点，界限同毫秒、过早或未来保持隔离', async () => {
    const id = stub()
    await id.initVisitorBoundary('has-history', now - 1000)
    await withRecovery(id, recovery => {
      expect(recovery.verifyBaseline('has-history', 0, now - 5)).toBe(true)
      expect(recovery.begin('has-history', 'cleanup', 0, false)).toBe(1)
      expect(recovery.complete('has-history', 'cleanup', 1)).toBe(true)
    })
    await withRecovery(id, recovery => {
      expect(recovery.mayRecover('missing', 0, objects, points(now + 1))).toBe(false)
      expect(recovery.mayRecover('has-history', 1, objects, points(now + 1, now))).toBe(false)
      expect(recovery.mayRecover('has-history', 1, objects, points(now + 1, now - 1))).toBe(false)
      expect(recovery.mayRecover('has-history', 1, objects, new Map([['visitor', now + 1]]))).toBe(false)
      expect(recovery.mayRecover('has-history', 1, [], new Map())).toBe(false)
      const unexpected = points(now + 1).set('unexpected', now + 1)
      expect(recovery.mayRecover('has-history', 1, objects, unexpected)).toBe(false)
      expect(recovery.mayRecover('has-history', 1, ['visitor', 'visitor'], points(now + 1))).toBe(false)
      expect(recovery.mayRecover('has-history', 1, objects, points(now + 1, now + 11))).toBe(false)
      expect(recovery.mayRecover('has-history', 1, objects, points(now + 1))).toBe(true)
    }, now + 10)
  })

  it('全删标记持久化并永久阻止旧身份恢复，普通访客不受影响', async () => {
    const id = stub()
    await id.initVisitorBoundary('deleted', now - 1000)
    await id.initVisitorBoundary('other', now - 1000)
    await withRecovery(id, recovery => {
      expect(recovery.verifyBaseline('deleted', 0, now - 5)).toBe(true)
      expect(recovery.verifyBaseline('other', 0, now - 5)).toBe(true)
      expect(recovery.begin('deleted', 'erase-everything', 0, true)).toBe(1)
      expect(recovery.complete('deleted', 'erase-everything', 1)).toBe(true)
      expect(recovery.complete('deleted', 'erase-everything', 1)).toBe(true)
    })
    await withRecovery(id, recovery => {
      expect(recovery.mayRecover('deleted', 1, objects, points(now + 1))).toBe(false)
      expect(recovery.begin('deleted', 'new-cleanup', 1, false)).toBeNull()
      expect(recovery.mayRecover('other', 0, objects, points(now + 1))).toBe(true)
    }, now + 10)
    await runInDurableObject(id, (_instance, state) => {
      expect(state.storage.sql.exec('SELECT * FROM deleted_visitor').toArray())
        .toEqual([{ user_id: 'deleted', deleted_at: now }])
      state.storage.kv.delete('boundary:deleted')
    })
    await id.initVisitorBoundary('deleted', now - 1)
    await runInDurableObject(id, (_instance, state) => {
      expect(state.storage.kv.get('boundary:deleted')).toBeUndefined()
    })
    await withRecovery(id, recovery => {
      expect(recovery.begin('deleted', 'same-id', 0, false)).toBeNull()
      expect(recovery.mayRecover('deleted', 0, objects, points(now + 1))).toBe(false)
    }, now + 10)
  })

  it('回拨时钟后完成界限不后退，初始化拒绝未来基线', async () => {
    const id = stub()
    await runInDurableObject(id, instance => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
      try { expect(() => instance.initVisitorBoundary('future', now + 1)).toThrow('invalid visitor baseline') }
      finally { clock.mockRestore() }
    })
    await id.initVisitorBoundary('clock', now - 100)
    await withRecovery(id, recovery => {
      expect(recovery.verifyBaseline('clock', 0, now - 50)).toBe(true)
      expect(recovery.begin('clock', 'A', 0, false)).toBe(1)
      expect(recovery.complete('clock', 'A', 1)).toBe(true)
      expect(recovery.begin('clock', 'B', 1, false)).toBe(2)
    })
    await withRecovery(id, recovery => expect(recovery.complete('clock', 'B', 2)).toBe(true), now - 10)
    await withRecovery(id, recovery => {
      expect(recovery.mayRecover('clock', 2, objects, points(now - 1))).toBe(false)
      expect(recovery.mayRecover('clock', 2, objects, points(now + 1))).toBe(true)
    }, now + 10)
  })

  it('旧版覆盖写产生的完成界限不能作为恢复依据', async () => {
    const id = stub()
    await id.initVisitorBoundary('legacy', now - 1000)
    await runInDurableObject(id, (_instance, state) => {
      state.storage.kv.put('boundary:legacy', { generation: 0, initializedAt: now - 1000, lastCompletedAt: now, operationId: 'old' })
    })
    expect(await withRecovery(id, recovery => recovery.mayRecover('legacy', 0, objects, points(now + 1)), now + 10))
      .toBe(false)
  })
})
