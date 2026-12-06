import { describe, expect, it } from 'vitest'
import { allowedUrl, readPage, READER_LIMITS } from '../../../src/sources/web-reader'
import { fakeItems, parseItems, search } from '../../../src/sources/zhihu'
import { readZhihuQuota } from '../../../src/sources/search-quota'

describe('读页地址检查（API-17、防 SSRF）', () => {
  it.each([
    'https://example.com/a?b=1', 'http://example.com/', 'https://example.com:443/x', 'http://example.com:80/',
    'http://172.32.0.1/', 'http://8.8.8.8/',
  ])('允许 %s', raw => expect(allowedUrl(raw)).not.toBeNull())

  it.each([
    'ftp://example.com/', 'file:///etc/passwd', 'javascript:alert(1)', 'not a url',
    'http://example.com:8080/', 'https://example.com:22/',
    'http://user:pw@example.com/', 'http://user@example.com/',
    'http://localhost/', 'http://localhost./', 'http://a.localhost/', 'http://printer.local/', 'http://svc.internal/',
    'http://127.0.0.1/', 'http://127.1/', 'http://0.0.0.0/', 'http://10.0.0.1/', 'http://172.16.0.1/', 'http://172.31.255.255/',
    'http://192.168.1.1/', 'http://169.254.169.254/latest/meta-data/', 'http://100.64.0.1/', 'http://198.18.0.1/',
    'http://224.0.0.1/', 'http://255.255.255.255/',
    'http://2130706433/', 'http://0x7f000001/', 'http://017700000001/',
    'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[fe80::1]/',
  ])('拒绝 %s', raw => expect(allowedUrl(raw)).toBeNull())
})

describe('知乎检索（外部依赖实测 §2 字段）', () => {
  it('parseItems 只取字典里的字段，缺 ContentID 的条目丢弃，链接必须是 http(s)，时间缺失为 null', () => {
    const items = parseItems({ Data: { Items: [
      { Title: '甲', ContentID: 'c1', ContentText: '摘要<em>词</em>', AuthorName: '答主', Url: 'https://zhihu.com/a?utm=1', EditTime: 1700000000 },
      { Title: '无 ID', ContentText: 'x' },
      { Title: '乙', ContentID: 'c2', ContentText: '', Url: 'javascript:alert(1)' },
    ] } })
    expect(items).toEqual([
      { contentId: 'c1', title: '甲', summary: '摘要<em>词</em>', author: '答主', url: 'https://zhihu.com/a?utm=1', editedAt: 1700000000 },
      { contentId: 'c2', title: '乙', summary: '', author: null, url: null, editedAt: null },
    ])
    expect(parseItems(null)).toEqual([])
    expect(parseItems({ Data: { Items: 'x' } })).toEqual([])
  })

  it('条数不超过 Count 上限 10', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ ContentID: 'c' + i }))
    expect(parseItems({ Data: { Items: many } })).toHaveLength(10)
  })

  it('非 live 模式只返回有界假响应，且不发请求', async () => {
    let called = 0
    const result = await search({ ZHIHU_MODE: 'fake' }, 'zhihu_search', '转产品', (async () => { called += 1; return new Response('{}') }) as typeof fetch)
    expect(called).toBe(0)
    expect(result).toEqual({ ok: true, items: fakeItems('zhihu_search', '转产品') })
    expect(fakeItems('global_search', 'q')).toHaveLength(2)
  })

  it('live 模式：缺密钥为 auth；429 为 rate_limited；401 为 auth；5xx 与异常为 unavailable；请求带 Bearer 且不跟随重定向', async () => {
    expect(await search({ ZHIHU_MODE: 'live' }, 'zhihu_search', 'q')).toEqual({ ok: false, reason: 'auth' })
    const reply = (status: number) => (async () => new Response('{}', { status })) as typeof fetch
    const env = { ZHIHU_MODE: 'live', ZHIHU_ACCESS_SECRET: 'secret-value' }
    expect(await search(env, 'zhihu_search', 'q', reply(429))).toEqual({ ok: false, reason: 'rate_limited' })
    expect(await search(env, 'zhihu_search', 'q', reply(401))).toEqual({ ok: false, reason: 'auth' })
    expect(await search(env, 'zhihu_search', 'q', reply(503))).toEqual({ ok: false, reason: 'unavailable' })
    expect(await search(env, 'zhihu_search', 'q', (async () => { throw new Error('network') }) as typeof fetch))
      .toEqual({ ok: false, reason: 'unavailable' })

    let seen: { url: string; init: RequestInit } | undefined
    const ok = await search(env, 'global_search', '读研 还是 工作', (async (url: string, init: RequestInit) => {
      seen = { url, init }
      return new Response(JSON.stringify({ Code: 0, Data: { Items: [{ ContentID: 'x', Title: 't' }] } }))
    }) as typeof fetch)
    expect(ok).toMatchObject({ ok: true })
    expect(seen?.url).toBe('https://developer.zhihu.com/api/v1/content/global_search?Query=%E8%AF%BB%E7%A0%94%20%E8%BF%98%E6%98%AF%20%E5%B7%A5%E4%BD%9C&Count=10')
    expect(seen?.init.redirect).toBe('manual')
    expect(new Headers(seen?.init.headers).get('X-Request-Timestamp')).toMatch(/^\d{10}$/)
    expect((seen?.init.headers as Record<string, string>).authorization).toBe('Bearer secret-value')
    expect(new Headers(seen?.init.headers).get('Content-Type')).toBe('application/json')
  })
})

it('两类检索均保留有效条目，元数据缺失的单项不影响同批卡片', () => {
  expect(parseItems({ Data: { Items: [null, {}, { ContentID: 'id', Title: '选题时先核实样本', Url: 'https://example.org/method' }] } }))
    .toEqual([{ contentId: 'id', title: '选题时先核实样本', url: 'https://example.org/method', summary: '', author: null, editedAt: null }])
})

it.each(['zhihu_search', 'global_search'] as const)('%s 仅接受 HTTP 和业务双成功响应', async endpoint => {
  const env = { ZHIHU_MODE: 'live', ZHIHU_ACCESS_SECRET: 'test-only' }
  const respond = (body: unknown) => (async () => Response.json(body)) as typeof fetch
  expect(await search(env, endpoint, '假查询', async () => Response.redirect('https://example.org/')))
    .toEqual({ ok: false, reason: 'unavailable' })
  expect(await search(env, endpoint, '假查询', respond({ Code: 20001 }))).toEqual({ ok: false, reason: 'auth' })
  expect(await search(env, endpoint, '假查询', respond({ Code: 30001 }))).toEqual({ ok: false, reason: 'rate_limited' })
  for (const body of [{ Code: 1 }, {}, { Code: 0, Data: {} }]) {
    expect(await search(env, endpoint, '假查询', respond(body))).toEqual({ ok: false, reason: 'unavailable' })
  }
  expect(await search(env, endpoint, '假查询', respond({ Code: 0, Data: { Items: [] } }))).toEqual({ ok: true, items: [] })
})

it('额度查询 HTTP 200 携带业务码 30001 时按限流处理', async () => {
  const respond = (async () => Response.json({ Code: 30001 })) as typeof fetch
  expect(await readZhihuQuota('test-only', respond)).toEqual({ ok: false, reason: 'rate_limited' })
})

it('读页接受字节上限内的来源，无长度头的超限页降级', async () => {
  const url = 'https://example.org/size'
  const read = (length: number) => readPage(url, async () => new Response('a'.repeat(length), { headers: { 'content-type': 'text/plain' } }))
  expect((await read(READER_LIMITS.maxBytes)).ok).toBe(true)
  expect((await read(READER_LIMITS.maxBytes + 1)).ok).toBe(false)
})
