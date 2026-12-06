import { env } from 'cloudflare:workers'
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { describe, expect, it, vi } from 'vitest'
import { handleAdminMetrics, handleAdminMode, verifyAdminToken } from '../../../src/ops/admin'
import type { MetricsDO } from '../../../src/do/metrics'

const namespace = (env as unknown as { METRICS: DurableObjectNamespace<MetricsDO> }).METRICS
const tokenEnv = { ADMIN_TOKEN: 'secret', METRICS: namespace }
const rate = () => namespace.get(namespace.idFromName('admin-rate'), { locationHint: 'apac' })
const global = () => namespace.get(namespace.idFromName('global'), { locationHint: 'apac' })

function request(path: string, init: RequestInit = {}) {
  return new Request(`https://prism.test${path}`, init)
}

describe('运维接口', () => {
  it('错误口令、缺少口令与访客 Cookie 都返回 401，响应禁止缓存且不回显口令', async () => {
    const headersList: HeadersInit[] = [
      { Authorization: '' }, { Authorization: 'Bearer wrong' }, { Authorization: 'Basic secret' }, { Cookie: 'session=a' },
    ]
    for (const headers of headersList) {
      const response = await handleAdminMetrics(request('/api/admin/metrics', { headers }), tokenEnv)
      expect(response.status).toBe(401)
      expect(response.headers.get('Cache-Control')).toBe('no-store')
      const body = await response.text()
      expect(JSON.parse(body)).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
      expect(body).not.toMatch(/wrong|secret/)
    }
  })

  it('比较等长摘要时始终使用 Workers 恒定时间原语', async () => {
    const compare = vi.spyOn(crypto.subtle, 'timingSafeEqual')
    const digest = vi.spyOn(crypto.subtle, 'digest')
    try {
      expect(await verifyAdminToken(request('/', { headers: { Authorization: 'Bearer secret' } }), {})).toBe(false)
      for (const candidate of ['s', 'wrong!', 'secret-and-more', 'secret']) {
        const input = request('/', { headers: { Authorization: `Bearer ${candidate}` } })
        expect(await verifyAdminToken(input, tokenEnv)).toBe(candidate === 'secret')
      }
      expect(compare.mock.calls.map(args => args.map(value => value.byteLength))).toEqual(Array(4).fill([32, 32]))
      expect(digest.mock.calls.map(args => args[0])).toEqual(Array(8).fill('SHA-256'))
    } finally {
      compare.mockRestore()
      digest.mockRestore()
    }
  })

  it('days 越限返回 400，正常请求返回信封与无样本数据', async () => {
    const headers = { Authorization: 'Bearer secret' }
    for (const [query, field] of [['days=8', 'days'], ['days=1&days=2', 'days'], ['unknown=1', 'query']]) {
      const bad = await handleAdminMetrics(request(`/api/admin/metrics?${query}`, { headers }), tokenEnv)
      expect(bad.status).toBe(400)
      expect(await bad.json()).toMatchObject({ error: { code: 'INVALID_ARGUMENT', details: { field } } })
    }
    const ok = await handleAdminMetrics(request('/api/admin/metrics', { headers }), tokenEnv)
    expect(ok.status).toBe(200)
    expect(ok.headers.get('Cache-Control')).toBe('no-store')
    expect(await ok.json()).toMatchObject({ ok: true, data: { groups: [], quota: { available: null } } })
  })

  it('匿名流量只访问独立限流对象，认证后才访问带 apac 提示的账本', async () => {
    const rateId = namespace.idFromName('admin-rate')
    const budgetId = namespace.idFromName('global')
    const get = vi.fn(namespace.get.bind(namespace))
    const bound = { idFromName: namespace.idFromName.bind(namespace), get } as unknown as DurableObjectNamespace
    for (const handle of [handleAdminMetrics, handleAdminMode]) {
      const response = await handle(request('/api/admin/test'), { ...tokenEnv, METRICS: bound })
      expect(response.status).toBe(401)
      await response.arrayBuffer()
    }
    expect(get.mock.calls).toEqual(Array(2).fill([rateId, { locationHint: 'apac' }]))
    const headers = { Authorization: 'Bearer secret', 'cf-connecting-ip': 'authenticated-source' }
    const result = await handleAdminMetrics(request('/api/admin/metrics', { headers }), { ...tokenEnv, METRICS: bound })
    expect(result.status).toBe(200)
    await result.arrayBuffer()
    expect(get.mock.calls.slice(2)).toEqual([[rateId, { locationHint: 'apac' }], [budgetId, { locationHint: 'apac' }]])
    await runInDurableObject(global(), (instance, state) => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-27T02:00:00Z'))
      try {
        expect(instance.reserve({ runId: 'budget-still-available', inputBytes: 1000, outputTokens: 100 }).granted).toBe(true)
        expect([...state.storage.kv.list({ prefix: 'admin-rate:' })]).toHaveLength(0)
      } finally { clock.mockRestore() }
    })
  })

  it('模式切换严格验参，重复设置可从另一 stub 读回', async () => {
    const headers = { Authorization: 'Bearer secret', 'Content-Type': 'application/json' }
    for (const body of [{ mode: 'fake' }, { mode: 'live', other: 1 }]) {
      const invalid = await handleAdminMode(request('/api/admin/mode', { method: 'POST', headers, body: JSON.stringify(body) }), tokenEnv)
      expect(invalid.status).toBe(400)
      await invalid.arrayBuffer()
    }

    for (const mode of ['replay', 'replay', 'live']) {
      const changed = await handleAdminMode(request('/api/admin/mode', {
        method: 'POST', headers, body: JSON.stringify({ mode }),
      }), tokenEnv)
      expect(await changed.json()).toMatchObject({ ok: true, data: { mode } })
      await evictDurableObject(global())
      const read = await handleAdminMetrics(request('/api/admin/metrics', { headers }), { ...tokenEnv })
      expect(await read.json()).toMatchObject({ ok: true, data: { mode } })
    }
  })

  it('两条路由在鉴权前共享 DO 计数，窗口到期后再放开', async () => {
    const source = `rate-${crypto.randomUUID()}`
    const headers = { Authorization: 'Bearer wrong', 'cf-connecting-ip': source }
    const get = () => handleAdminMetrics(request('/api/admin/metrics', { headers }), { ...tokenEnv })
    const post = () => handleAdminMode(request('/api/admin/mode', { method: 'POST', headers }), { ...tokenEnv })
    const responses = await Promise.all(Array.from({ length: 30 }, (_, i) => i % 2 ? get() : post()))
    for (const response of responses) {
      expect(response.status).toBe(401)
      await response.arrayBuffer()
    }

    const limited = await post()
    expect(limited.status).toBe(429)
    expect(limited.headers.get('Cache-Control')).toBe('no-store')
    expect(await limited.json()).toMatchObject({ ok: false, error: { code: 'RATE_LIMITED' } })

    const anotherStub = rate()
    const independent = request('/api/admin/metrics', { headers: { 'cf-connecting-ip': 'fresh-source' } })
    const response = await handleAdminMetrics(independent, tokenEnv)
    expect(response.status).toBe(401)
    await response.arrayBuffer()
    await evictDurableObject(anotherStub)
    expect(await anotherStub.takeAdminRequest(source)).toBe(false)
    // 只登记过一次的来源同样保守地判满，未出现过的来源仍有独立额度。
    expect(await anotherStub.takeAdminRequest('fresh-source')).toBe(false)
    expect(await anotherStub.takeAdminRequest('unseen-source')).toBe(true)
  })

  it('每个来源每窗口只写一次，轮换短期标识，通过 alarm 回收旧键和密钥', async () => {
    const instance = rate()
    const source = '192.0.2.42'
    const first = Math.floor(Date.now() / 60_000) * 60_000 + 120_000
    let oldId = ''
    await runInDurableObject(instance, async (object, state) => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(first)
      const prefix = `admin-rate:${String(first).padStart(16, '0')}:`
      const put = vi.spyOn(Object.getPrototypeOf(state.storage.kv), 'put')
      try {
        await state.storage.deleteAlarm()
        for (let i = 0; i < 31; i++) expect(await object.takeAdminRequest(source)).toBe(i < 30)
        const keys = [...state.storage.kv.list({ prefix })].map(([key]) => key)
        expect(keys).toHaveLength(2)
        expect(put.mock.calls.filter(([key]) => String(key).startsWith(prefix + 'source:'))).toHaveLength(1)
        expect(put.mock.calls.filter(([key]) => key === prefix + 'seed')).toHaveLength(1)
        expect(await state.storage.getAlarm()).toBe(first + 60_000)
        oldId = keys.find(key => key.startsWith(prefix + 'source:'))!.split(':').at(-1)!
        expect(oldId).toMatch(/^[a-f0-9]{32}$/)
        expect(keys.join(',')).not.toContain(source)
        clock.mockReturnValue(first + 60_000)
        await object.alarm()
        expect([...state.storage.kv.list({ prefix })]).toHaveLength(0)
        expect(await object.takeAdminRequest(source)).toBe(true)
        const active = [...state.storage.kv.list({ prefix: 'admin-rate:' })].filter(([key]) => key.includes(':source:'))
        expect(active).toHaveLength(1)
        expect(active[0][0].split(':').at(-1)).not.toBe(oldId)
      } finally {
        put.mockRestore()
        clock.mockRestore()
      }
    })
  })

  it('定时事件会回收过期来源，即使没有后续请求', async () => {
    const object = rate()
    const oldWindow = Math.floor(Date.now() / 60_000) * 60_000 - 120_000
    const prefix = `admin-rate:${String(oldWindow).padStart(16, '0')}:`
    await runInDurableObject(object, async (_instance, state) => {
      state.storage.kv.put(prefix + 'seed', new Uint8Array(32))
      state.storage.kv.put(prefix + 'source:fixture', true)
      await state.storage.setAlarm(Date.now() + 60_000)
    })
    expect(await runDurableObjectAlarm(object)).toBe(true)
    await runInDurableObject(object, (_instance, state) => {
      expect([...state.storage.kv.list({ prefix })]).toHaveLength(0)
    })
  })

  it('限流对象也在迁移登记成功后才接收请求', async () => {
    const object = rate()
    await object.getMode()
    const before = await runInDurableObject(object, (_instance, state) => {
      state.storage.sql.exec('DROP INDEX uq_turn_metric_run')
      state.storage.sql.exec('DELETE FROM schema_migration WHERE version = 2')
      state.storage.sql.exec(`CREATE TRIGGER abort_rate_migration BEFORE INSERT ON schema_migration
        WHEN NEW.version = 2 BEGIN SELECT RAISE(ABORT, 'test rate migration rollback'); END`)
      return [...state.storage.kv.list({ prefix: 'admin-rate:' })].map(([key]) => key)
    })
    await evictDurableObject(object)
    await runInDurableObject(object, async (instance, state) => {
      expect(() => instance.takeAdminRequest('isolated')).toThrow('test rate migration rollback')
      await expect(instance.alarm()).rejects.toThrow('test rate migration rollback')
      expect([...state.storage.kv.list({ prefix: 'admin-rate:' })].map(([key]) => key)).toEqual(before)
      state.storage.sql.exec('DROP TRIGGER abort_rate_migration')
      expect(await instance.takeAdminRequest('isolated')).toBe(true)
    })
  })
})
