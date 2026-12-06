// 运行器集成测试。先执行 npm run build 与 node scripts/build-pages.mjs。
// 用生产入口 server.mjs 起子进程（密钥走文件、假上游），覆盖：Pages 路由与缓存头、SSE 不缓冲、
// 进程重启后事项仍在且订阅可续传、DO alarm 在重启后照常触发、管理口限流按 Caddy 传来的客户端 IP 计数。
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, before, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { uuidv7 } from '../../../worker/src/lib/ids.ts'
import { processTreeRss } from '../server.mjs'
import { assembleTestRelease, spawnServer, TEST_ADMIN, writeSecretsFile } from './harness.mjs'

let work, releaseDir, dataDir, secretsFile, server, origin

async function start() {
  server = spawnServer(releaseDir, dataDir, { secretsFile })
  origin = await server.ready
}

before(async () => {
  work = mkdtempSync(join(tmpdir(), 'prism-selfhost-it-'))
  releaseDir = assembleTestRelease(join(work, 'release'))
  dataDir = join(work, 'data')
  secretsFile = writeSecretsFile(work)
  await start()
})

after(async () => {
  await server?.stop()
  rmSync(work, { recursive: true, force: true })
})

// 以 Caddy 的身份请求：带 X-Forwarded-For / X-Forwarded-Proto。
function api(path, { cookie = '', body, ip = '203.0.113.10', headers = {}, signal } = {}) {
  return fetch(new URL(path, origin), {
    method: body === undefined ? 'GET' : 'POST', signal: signal ?? AbortSignal.timeout(20_000),
    headers: { cookie, 'x-forwarded-for': ip, 'x-forwarded-proto': 'https', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

async function data(response) {
  const body = await response.json()
  assert.equal(body.ok, true, JSON.stringify(body.error))
  return body.data
}

/** 读 SSE，直到 predicate 满足；返回已解析的事件和读取器。 */
async function readEvents(response, predicate, timeoutMs = 10_000) {
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /^text\/event-stream/)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const events = []
  let buffer = ''
  const deadline = Date.now() + timeoutMs
  while (!predicate(events)) {
    const left = deadline - Date.now()
    assert.ok(left > 0, 'timed out waiting for SSE events: ' + JSON.stringify(events.map(e => e.type)))
    const chunk = await Promise.race([reader.read(), delay(left).then(() => ({ timeout: true }))])
    if (chunk.timeout) continue
    if (chunk.done) break
    buffer += decoder.decode(chunk.value, { stream: true })
    let end
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      const dataLine = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n')
      if (dataLine) events.push(JSON.parse(dataLine))
    }
  }
  return { events, reader }
}

test('static routing, cache headers and Pages-only files match Cloudflare Pages', async () => {
  const home = await fetch(new URL('/', origin))
  assert.equal(home.status, 200)
  assert.equal(home.headers.get('cache-control'), 'no-cache')
  const html = await home.text()
  const asset = /\/(v21\/[^"]+\.js)/.exec(html)[1]
  const script = await fetch(new URL(asset, origin), { headers: { 'accept-encoding': 'gzip' } })
  assert.equal(script.status, 200)
  assert.equal(script.headers.get('cache-control'), 'public, max-age=31536000, immutable')
  await script.arrayBuffer()
  // 没有 404.html：未知路径回退到首页；Pages 内部文件不以原文提供。
  for (const path of ['/m/some-id/chat', '/_worker.js', '/_routes.json', '/_headers']) {
    const response = await fetch(new URL(path, origin))
    assert.equal(response.status, 200, path)
    assert.match(response.headers.get('content-type'), /^text\/html/, path)
    assert.doesNotMatch(await response.text(), /env\.API_WORKER|"include"|max-age=31536000/, path)
  }
  const redirect = await fetch(new URL('/index.html', origin), { redirect: 'manual' })
  assert.equal(redirect.status, 308)
  assert.equal(redirect.headers.get('location'), '/')
  for (const path of ['/cdn-cgi/handler/scheduled', '/__cf_local/imagedelivery/x']) assert.equal((await fetch(new URL(path, origin))).status, 404, path)
  const missing = await api('/api/nope')
  assert.equal(missing.status, 404)
  assert.equal((await missing.json()).error.code, 'NOT_FOUND')
})

let cookie, matterId, lastSeq

test('session, matter creation and an unbuffered matter subscription through the proxy', async () => {
  const session = await api('/api/session', { body: {} })
  await data(session)
  assert.match(session.headers.get('set-cookie'), /^prism_session=[^;]+; HttpOnly; Secure; SameSite=Lax; Path=\/api/)
  cookie = session.headers.get('set-cookie').split(';')[0]
  const created = await data(await api('/api/commands', { cookie, body: { requestId: uuidv7(), command: { type: 'start', topic: '自托管验收：读研还是工作', scenario: 'research' } } }))
  matterId = created.created
  assert.ok(matterId)
  const started = Date.now()
  const stream = await api(`/api/matters/${matterId}/events`, { cookie, signal: AbortSignal.timeout(30_000) })
  // 快照应在连接建立后立即送达，而不是等流结束（Caddy 和转发层都不能缓冲）。
  const { events, reader } = await readEvents(stream, list => list.some(e => e.type === 'snapshot'))
  assert.ok(Date.now() - started < 5000, 'snapshot took ' + (Date.now() - started) + 'ms')
  const snapshot = events.find(e => e.type === 'snapshot')
  assert.equal(snapshot.matter.id, matterId)
  lastSeq = Math.max(...events.map(e => e.seq))
  await reader.cancel()
})

test('restarting the process keeps matters; a subscription cut by the restart resumes from its cursor', async () => {
  const stream = await api(`/api/matters/${matterId}/events?since=${lastSeq}`, { cookie, headers: { 'last-event-id': String(lastSeq) }, signal: AbortSignal.timeout(60_000) })
  assert.equal(stream.status, 200)
  const reader = stream.body.getReader()
  const stopped = await server.stop()
  assert.equal(stopped.code, 0, server.lines.join('\n'))
  assert.ok(server.lines.some(line => /stopping signal=SIGTERM/.test(line)))
  // 订阅随进程退出而断开
  for (;;) {
    const chunk = await reader.read().catch(() => ({ done: true }))
    if (chunk.done) break
  }
  await start()
  const workspace = await data(await api('/api/workspace', { cookie }))
  assert.ok(JSON.stringify(workspace).includes(matterId), 'matter is still listed after restart')
  // 带游标重连（客户端的 Last-Event-ID 续传）：从断点之后补发已提交事件，而不是从头开始。
  const cursor = lastSeq - 1
  const resumed = await api(`/api/matters/${matterId}/events?since=${cursor}`, { cookie, headers: { 'last-event-id': String(cursor) } })
  const { events, reader: again } = await readEvents(resumed, list => list.some(e => e.seq >= lastSeq), 15_000)
  assert.ok(events.every(e => e.seq > cursor), JSON.stringify(events.map(e => [e.type, e.seq])))
  await again.cancel()
  const after = await api(`/api/matters/${matterId}/events`, { cookie })
  const { events: fresh, reader: third } = await readEvents(after, list => list.some(e => e.type === 'snapshot'))
  assert.equal(fresh.find(e => e.type === 'snapshot').matter.id, matterId)
  await third.cancel()
})

function adminRateKeys() {
  const dir = join(dataDir, 'do', 'prismagent-selfhost-MetricsDO')
  const keys = []
  for (const name of readdirSync(dir).filter(n => n.endsWith('.sqlite') && n !== 'metadata.sqlite')) {
    const db = new DatabaseSync(join(dir, name), { readOnly: true })
    try {
      keys.push(...db.prepare("SELECT key FROM _cf_KV WHERE key LIKE 'admin-rate:%source:%'").all().map(row => row.key))
    } catch {} finally { db.close() }
  }
  return keys
}

test('admin rate limit is keyed by the forwarded client IP, survives a restart, and its alarm fires after the restart', { timeout: 150_000 }, async () => {
  const admin = ip => api('/api/admin/metrics', { ip, headers: { authorization: 'Bearer ' + TEST_ADMIN, 'cf-connecting-ip': '192.0.2.1' } })
  // 留出余量：在一分钟窗口的前半段开始
  const windowMs = 60_000
  if (Date.now() % windowMs > 40_000) await delay(windowMs - (Date.now() % windowMs) + 200)
  const windowStart = Math.floor(Date.now() / windowMs) * windowMs
  const first = await admin('198.51.100.7')
  assert.equal(first.status, 200, server.lines.slice(-20).join('\n'))
  await server.stop()
  assert.equal(adminRateKeys().filter(key => key.includes(String(windowStart).padStart(16, '0'))).length, 1, 'source recorded on disk')
  await start()
  // 同一窗口内重建实例：已登记的来源按满额处理；伪造的 CF-Connecting-IP 被丢弃，按 X-Forwarded-For 计数
  if (Math.floor(Date.now() / windowMs) * windowMs === windowStart) {
    const limited = await admin('198.51.100.7')
    assert.equal(limited.status, 429)
    assert.equal((await limited.json()).error.code, 'RATE_LIMITED')
    assert.equal((await admin('198.51.100.8')).status, 200)
  }
  // 停机跨过窗口结束时刻，再启动：过期的 alarm 应在启动后触发，清理该窗口的登记
  await server.stop()
  const due = windowStart + windowMs
  if (Date.now() < due + 1000) await delay(due + 1000 - Date.now())
  assert.ok(adminRateKeys().some(key => key.includes(String(windowStart).padStart(16, '0'))), 'keys still present while stopped')
  await start()
  const deadline = Date.now() + 20_000
  while (adminRateKeys().some(key => key.includes(String(windowStart).padStart(16, '0')))) {
    assert.ok(Date.now() < deadline, 'alarm did not clean the expired window after restart')
    await delay(250)
  }
})

test('memory of the process tree stays within the budget and logs contain no user content', async () => {
  await delay(1000)
  const mb = Math.round(processTreeRss(server.child.pid) / 1048576)
  console.log(`# selfhost process tree rss=${mb}MB (${process.platform})`)
  assert.ok(mb > 20 && mb < 400, 'rss ' + mb)
  const logs = server.lines.join('\n')
  assert.doesNotMatch(logs, /自托管验收|读研还是工作|local-test-admin|local-test-session/)
})
