import { env } from 'cloudflare:workers'
import { evictDurableObject, runInDurableObject } from 'cloudflare:test'
import { describe, expect, it, vi } from 'vitest'
import type { Env } from '../../../src/env'
import { MetricsDO } from '../../../src/do/metrics'
import { guardedSearch } from '../../../src/sources/search-quota'
import type { SearchEndpoint } from '../../../src/sources/zhihu'

const namespace = (env as unknown as Env).METRICS as DurableObjectNamespace<MetricsDO>
const live = { ZHIHU_MODE: 'live', ZHIHU_ACCESS_SECRET: 'fixture-credential' }
const ttl = 10 * 60_000
const endpoints = ['zhihu_search', 'global_search'] as const

function quota(site: number, web: number) {
  return Response.json({ Code: 0, Data: endpoints.map((APIID, i) => {
    const remaining = [site, web][i]
    return { APIID, TotalQuota: 10, TotalUsed: 10 - remaining, RemainingQuota: remaining }
  }) })
}

// Only the transport and the binding lookup are injected. Admission uses real MetricsDO storage.
function fixture(state: DurableObjectState, quotaReply: () => Response | Promise<Response>,
  searchReply = () => Response.json({ Code: 0, Data: { Items: [] } })) {
  const quotaFetch = vi.fn<typeof fetch>(async () => quotaReply())
  const metrics = new MetricsDO(state, live, quotaFetch)
  const searchFetch = vi.fn<typeof fetch>(async () => searchReply())
  const METRICS = { getByName: (name: string) => {
    expect(name).toBe('global')
    return metrics
  } } as unknown as Env['METRICS']
  const send = (endpoint: SearchEndpoint, query: string, allowed = async () => true, config = live) =>
    guardedSearch({ ...config, METRICS }, endpoint, query, allowed, searchFetch)
  return { send, quotaFetch, searchFetch, metrics }
}

describe.each(['职业方向选择', '升学与科研方案选择'])('%s · 知乎实发前预检', query => {
  it('并发共用一次额度查询，每个端点独立领用，合计余额不能替另一端放行', async () => {
    const stub = namespace.newUniqueId()
    await runInDurableObject(namespace.get(stub), async (_, state) => {
      const f = fixture(state, () => quota(1, 2))
      const results = await Promise.all([...endpoints, ...endpoints, ...endpoints].map(ep => f.send(ep, query)))
      expect(results.filter(result => result.ok)).toHaveLength(3)
      expect(results.filter(result => !result.ok)).toEqual(Array(3).fill({ ok: false, reason: 'rate_limited' }))
      expect(f.quotaFetch).toHaveBeenCalledTimes(1)
      const [url, options] = f.quotaFetch.mock.calls[0]
      const target = new URL(String(url))
      expect(target.origin + target.pathname).toBe('https://developer.zhihu.com/api/v1/quota')
      expect(target.searchParams.get('APIIDs')).toBe(endpoints.join(','))
      expect(target.searchParams.has('Query')).toBe(false)
      expect(options?.redirect).toBe('manual')
      expect(new Headers(options?.headers).get('authorization')).toBe('Bearer fixture-credential')
      expect(new Headers(options?.headers).get('x-request-timestamp')).toMatch(/^\d{10}$/)
      expect(options?.signal).toBeDefined()
      const paths = f.searchFetch.mock.calls.map(([url]) => new URL(String(url)).pathname)
      expect(paths.filter(path => path.endsWith('/zhihu_search'))).toHaveLength(1)
      expect(paths.filter(path => path.endsWith('/global_search'))).toHaveLength(2)
      expect(f.metrics.getAdminMetrics().quota).toEqual({ available: 3, fetchedAt: expect.any(Number) })
    })
  })

  it('初始越权和缺凭据均无外发；余额返回时撤权也挡住检索正文', async () => {
    await runInDurableObject(namespace.get(namespace.newUniqueId()), async (_, state) => {
      let open = true
      const f = fixture(state, () => { open = false; return quota(1, 1) })
      for (const allowed of [async () => false, async () => { throw Error('directory unavailable') }]) {
        expect((await f.send('zhihu_search', query, allowed)).ok).toBe(false)
      }
      expect(await f.send('zhihu_search', query, async () => true, { ...live, ZHIHU_ACCESS_SECRET: '' }))
        .toEqual({ ok: false, reason: 'auth' })
      expect(f.quotaFetch).toHaveBeenCalledTimes(0)
      expect(f.searchFetch).toHaveBeenCalledTimes(0)
      expect((await f.send('zhihu_search', query, async () => open)).ok).toBe(false)
      expect(f.quotaFetch).toHaveBeenCalledTimes(1)
      expect(f.searchFetch).toHaveBeenCalledTimes(0)
    })
  })

  it('fake 只产出本地样本，replay 禁止真实查询', async () => {
    await runInDurableObject(namespace.get(namespace.newUniqueId()), async (_, state) => {
      const f = fixture(state, () => quota(3, 3))
      const fake = await f.send('global_search', query, async () => true, { ...live, ZHIHU_MODE: 'fake' })
      expect(fake.ok && fake.items.length).toBeGreaterThan(0)
      expect((await f.send('global_search', query, async () => true, { ...live, ZHIHU_MODE: 'replay' })).ok).toBe(false)
      expect(f.quotaFetch).toHaveBeenCalledTimes(0)
      expect(f.searchFetch).toHaveBeenCalledTimes(0)
    })
  })
})

it.each([
  ['429', () => new Response(null, { status: 429 }), 'rate_limited'],
  ['403', () => new Response(null, { status: 403 }), 'auth'],
  ['重定向', () => Response.redirect('https://example.org/quota'), 'unavailable'],
  ['业务鉴权', () => Response.json({ Code: 20001 }), 'auth'],
  ['损坏响应', () => new Response('{'), 'unavailable'],
  ['缺额度项', () => Response.json({ Code: 0, Data: [] }), 'unavailable'],
  ['缺额度证据', () => Response.json({ Code: 0, Data: [{ APIID: 'zhihu_search', RemainingQuota: 9 }] }), 'unavailable'],
  ['网络失败', () => { throw Error('upstream raw failure') }, 'unavailable'],
] as const)('预检%s：重开实例后仍按原窗口降级，不借用过期余额', async (_, response, reason) => {
  const id = namespace.get(namespace.newUniqueId())
  const start = Date.now()
  const check = async (offset: number, reply: () => Response, calls: number, succeeds: boolean) => {
    await runInDurableObject(id, async (_instance, state) => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(start + offset)
      try {
        const f = fixture(state, reply)
        const result = await f.send('zhihu_search', '研究方向')
        expect(result).toEqual(succeeds ? { ok: true, items: [] } : { ok: false, reason })
        expect(f.quotaFetch).toHaveBeenCalledTimes(calls)
        expect(f.searchFetch).toHaveBeenCalledTimes(succeeds ? 1 : 0)
      } finally { clock.mockRestore() }
    })
  }
  await check(0, () => quota(5, 5), 1, true)
  await check(ttl - 1, () => quota(5, 5), 0, true)
  await check(ttl, response, 1, false)
  await check(2 * ttl - 1, () => quota(5, 5), 0, false)
  await check(2 * ttl, () => quota(5, 5), 1, true)
})

it.each([
  [429, 'rate_limited'], [403, 'auth'], [503, 'unavailable'],
] as const)('检索 HTTP %s 保留已领用名额，失败不自动重发', async (status, reason) => {
  await runInDurableObject(namespace.get(namespace.newUniqueId()), async (_, state) => {
    const f = fixture(state, () => quota(1, 2), () => new Response(null, { status }))
    expect(await f.send('zhihu_search', '职业方向')).toEqual({ ok: false, reason })
    expect(await f.send('zhihu_search', '科研方向')).toEqual({ ok: false, reason: 'rate_limited' })
    expect(f.searchFetch).toHaveBeenCalledTimes(1)
    expect(f.quotaFetch).toHaveBeenCalledTimes(1)
  })
})

it('workerd 驱逐对象后仍保留已领用的端点额度', async () => {
  const id = namespace.get(namespace.newUniqueId())
  await runInDurableObject(id, async (_, state) => {
    const f = fixture(state, () => quota(1, 1))
    expect((await f.metrics.claimZhihuSearch('zhihu_search')).ok).toBe(true)
    expect(f.quotaFetch).toHaveBeenCalledTimes(1)
  })
  await evictDurableObject(id)
  await runInDurableObject(id, async (_, state) => {
    const f = fixture(state, () => quota(10, 10))
    expect(await f.metrics.claimZhihuSearch('zhihu_search')).toEqual({ ok: false, reason: 'rate_limited' })
    expect((await f.metrics.claimZhihuSearch('global_search')).ok).toBe(true)
    expect(f.quotaFetch).toHaveBeenCalledTimes(0)
  })
}, 20_000)

it('授权复核期间额度窗口已过期，旧许可不能发送', async () => {
  await runInDurableObject(namespace.get(namespace.newUniqueId()), async (_, state) => {
    const start = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
    try {
      const f = fixture(state, () => quota(2, 2))
      let checks = 0
      const allowed = async () => {
        if (++checks === 2) clock.mockReturnValue(start + ttl)
        return true
      }
      expect(await f.send('global_search', '科研方向', allowed)).toEqual({ ok: false, reason: 'unavailable' })
      expect(f.searchFetch).toHaveBeenCalledTimes(0)
    } finally { clock.mockRestore() }
  })
})

it('重复的端点读数不可用，同次返回的独立有效读数仍可使用', async () => {
  await runInDurableObject(namespace.get(namespace.newUniqueId()), async (_, state) => {
    const pair = { APIID: 'global_search', TotalQuota: 4, TotalUsed: 3, RemainingQuota: 1 }
    const f = fixture(state, () => Response.json({ Code: 0, Data: [pair, pair, { ...pair, APIID: 'zhihu_search' }] }))
    expect(await f.send('global_search', '科研方向')).toEqual({ ok: false, reason: 'unavailable' })
    expect((await f.send('zhihu_search', '职业方向')).ok).toBe(true)
    expect(f.quotaFetch).toHaveBeenCalledTimes(1)
    expect(f.searchFetch).toHaveBeenCalledTimes(1)
    expect(f.metrics.getAdminMetrics().quota).toEqual({ available: null, fetchedAt: null })
  })
})
