// 自托管运行时：在 Node 里启动 Miniflare（workerd），并在它前面放一个只监听回环地址的转发层。
// 生产入口是 server.mjs，测试直接调用 startSelfHost。本文件只依赖 Node 内置模块和 miniflare，
// 发布包在服务器上只装这一个依赖。
import { readdirSync, readFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import { join, resolve } from 'node:path'
import { pipeline } from 'node:stream'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'

export const SECRET_NAMES = ['SESSION_HMAC_KEY', 'ADMIN_TOKEN', 'DEEPSEEK_API_KEY', 'ZHIHU_ACCESS_SECRET', 'MODEL_CREDENTIAL_KEY']
export const DEFAULT_PORT = 8788
export const DEFAULT_DATA_DIR = '/var/lib/prismagent'

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
// 逐跳头不转发（RFC 9110 §7.6.1）。
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'te', 'trailer', 'upgrade',
  'proxy-authorization', 'proxy-authenticate'])
// Cloudflare 边缘会覆盖这些头；Miniflare 会信任 MF-* 开发头，所以客户端发来的一律丢弃，再由这里重新写入。
const SPOOFABLE = /^(cf-|mf-|x-forwarded-|forwarded$|x-real-ip$|true-client-ip$|cdn-loop$)/

/** 读取构建时生成的运行清单，见 build.mjs。 */
export function readManifest(releaseDir) {
  const manifest = JSON.parse(readFileSync(join(releaseDir, 'manifest.json'), 'utf8'))
  if (manifest.schema !== 1 || !manifest.worker?.name || !Array.isArray(manifest.worker.durableObjects)) {
    throw new Error('Invalid self-host manifest')
  }
  return manifest
}

/** 把逗号分隔的 X-Forwarded-For 解析为最右侧（离本机最近的一跳写入的）合法地址。 */
export function rightmostForwardedIp(value) {
  if (typeof value !== 'string') return null
  const parts = value.split(',').map(part => part.trim()).filter(Boolean)
  for (let i = parts.length - 1; i >= 0; i--) {
    const ip = parts[i].replace(/^\[(.*)\]$/, '$1')
    if (isIP(ip)) return ip
  }
  return null
}

function peerAddress(address) {
  if (!address) return null
  return address.startsWith('::ffff:') && isIP(address.slice(7)) === 4 ? address.slice(7) : address
}

/**
 * 计算转发给 workerd 的请求头。
 * - 只有来自本机回环的连接（Caddy）才采信 X-Forwarded-For / X-Forwarded-Proto；
 * - 客户端自带的 CF-*、MF-*、X-Forwarded-* 全部丢弃；
 * - 设置 publicOrigin 后，Worker 看到的 URL 一律是该源，与 Cloudflare 自定义域上一致。
 */
export function forwardHeaders(rawHeaders, remoteAddress, { publicOrigin, defaultProto = 'http' } = {}) {
  const headers = []
  let host
  let forwardedFor
  let forwardedProto
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i]
    const lower = name.toLowerCase()
    const value = rawHeaders[i + 1]
    if (lower === 'host') { host ??= value; continue }
    if (lower === 'x-forwarded-for') { forwardedFor = forwardedFor === undefined ? value : forwardedFor + ', ' + value; continue }
    if (lower === 'x-forwarded-proto') { forwardedProto ??= value; continue }
    if (HOP_BY_HOP.has(lower) || SPOOFABLE.test(lower)) continue
    headers.push(name, value)
  }
  const peer = peerAddress(remoteAddress)
  const trusted = LOOPBACK.has(remoteAddress) || peer === '127.0.0.1'
  const client = (trusted && rightmostForwardedIp(forwardedFor)) || peer || '127.0.0.1'
  let proto = trusted && /^https?$/i.test(forwardedProto?.split(',')[0].trim() ?? '') ? forwardedProto.split(',')[0].trim().toLowerCase() : defaultProto
  if (publicOrigin) {
    const origin = new URL(publicOrigin)
    host = origin.host
    proto = origin.protocol.slice(0, -1)
  }
  headers.push('Host', host ?? '127.0.0.1')
  headers.push('X-Forwarded-Proto', proto)
  headers.push('X-Forwarded-For', client)
  headers.push('CF-Connecting-IP', client)
  headers.push('MF-Disable-Pretty-Error', 'true')
  return { headers, client, proto }
}

/** 把路径中的编号折叠掉，日志只留路由类别。 */
export function routeClass(path) {
  const pathname = path.split('?')[0]
  if (!pathname.startsWith('/api/')) return pathname.startsWith('/v21/') ? '/v21/*' : pathname === '/' ? '/' : '/<static>'
  return pathname.replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi, '/:id')
    .replace(/\/[A-Za-z0-9_-]{16,}(?=\/|$)/g, '/:id')
}

/** workerd 的运行日志可能带异常消息，只保留级别和错误类名，不输出原文。 */
export function sanitizeRuntimeLog(level, message) {
  const text = String(message ?? '')
  if (text.startsWith('metrics: v2 metric count conflicts')) return text.slice(0, 80)
  const error = /(?:^|\s)(?:Uncaught (?:\(in promise\) )?)?([A-Z][A-Za-z]*Error)\b/.exec(text)?.[1]
  return error ? 'runtime ' + level + ' ' + error : 'runtime ' + level + ' (message suppressed)'
}

function workerModules(workerDir) {
  return [{ type: 'ESModule', path: resolve(workerDir, 'index.js') },
    ...readdirSync(workerDir).filter(name => name.endsWith('.sql')).sort().map(name => ({ type: 'Text', path: resolve(workerDir, name) }))]
}

/** 与 worker/test/e2e/local-preview.mjs 相同的两段 Worker 布局，只是配置来自发布清单。 */
export function miniflareOptions({ releaseDir, manifest = readManifest(releaseDir), secrets, dataDir, vars = {}, outboundService, log }) {
  const workerDir = resolve(releaseDir, 'worker')
  const assetsDir = resolve(releaseDir, 'pages')
  const pagesWorkerDir = resolve(releaseDir, 'pages-worker')
  const missing = SECRET_NAMES.filter(name => typeof secrets?.[name] !== 'string' || !secrets[name])
  if (missing.length) throw new Error('Missing secrets: ' + missing.join(', '))
  const { worker, pages } = manifest
  return convertV4MiniflareOptions({
    cf: false, host: '127.0.0.1', port: 0,
    resourcePersistencePath: resolve(dataDir),
    telemetry: { enabled: false }, logRequests: false, stripDisablePrettyError: true,
    unsafeLocalExplorer: false,
    ...(log ? { handleStructuredLogs: ({ level, message }) => log(sanitizeRuntimeLog(level, message)) } : {}),
    workers: [
      { name: 'pages', compatibilityDate: pages.compatibilityDate,
        modulesRoot: pagesWorkerDir, modules: [{ type: 'ESModule', path: resolve(pagesWorkerDir, '_worker.js') }],
        serviceBindings: { [pages.serviceBinding]: worker.name },
        // Pages 不公开 _worker.js 和 _routes.json，它们放在资源目录之外；没有 404.html 时 Pages 按单页应用回退到首页。
        assets: { directory: assetsDir, binding: 'ASSETS', run_worker_first: pages.routes.include, routerConfig: { has_user_worker: true },
          assetConfig: { not_found_handling: pages.notFoundHandling } },
        ...(outboundService ? { outboundService } : {}) },
      { name: worker.name, compatibilityDate: worker.compatibilityDate, compatibilityFlags: worker.compatibilityFlags,
        modulesRoot: workerDir, modules: workerModules(workerDir),
        bindings: { ...worker.vars, ...vars, ...Object.fromEntries(SECRET_NAMES.map(name => [name, secrets[name]])) },
        durableObjects: Object.fromEntries(worker.durableObjects.map(b => [b.name, { className: b.className, useSQLite: true }])),
        ...(outboundService ? { outboundService } : {}) },
    ],
  })
}

const GENERIC_500 = JSON.stringify({ ok: false, error: { code: 'INTERNAL_ERROR', message: '服务暂时不可用，请稍后重试。' } })
const BAD_GATEWAY = JSON.stringify({ ok: false, error: { code: 'UPSTREAM_ERROR', message: '服务正在重启，请稍后重试。' } })

/**
 * 启动运行器。返回值与 Miniflare 实例的测试用法兼容：`ready` 解析为对外地址，`dispose()` 关闭。
 * tls 只供本地测试模拟 HTTPS 入口；生产由 Caddy 终止 TLS。
 */
export function startSelfHost({ releaseDir, dataDir = DEFAULT_DATA_DIR, host = '127.0.0.1', port = DEFAULT_PORT, secrets,
  vars, publicOrigin, outboundService, tls, log = () => {} }) {
  const mf = new Miniflare(miniflareOptions({ releaseDir, secrets, dataDir, vars, outboundService, log }))
  const agent = new http.Agent({ keepAlive: true, maxSockets: 512 })
  const streams = new Set()
  let upstream
  let closing = false
  const counters = { requests: 0, errors: 0, sse: 0 }

  async function handle(req, res) {
    counters.requests++
    const started = Date.now()
    const path = req.url ?? '/'
    if (!path.startsWith('/') || /^\/(cdn-cgi|__cf_local)(\/|$)/.test(path)) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end('Not Found')
      return
    }
    if (closing || !upstream) {
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'retry-after': '2' }).end(BAD_GATEWAY)
      return
    }
    const { headers } = forwardHeaders(req.rawHeaders, req.socket.remoteAddress, { publicOrigin, defaultProto: tls ? 'https' : 'http' })
    const proxied = http.request({ agent, host: upstream.hostname, port: upstream.port, method: req.method, path, headers })
    const abort = () => { if (!res.writableFinished) proxied.destroy() }
    res.once('close', abort)
    proxied.once('error', () => {
      counters.errors++
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(BAD_GATEWAY)
        log(`proxy ${req.method} ${routeClass(path)} 502 ${Date.now() - started}ms`)
      } else res.destroy()
    })
    proxied.once('response', upstreamRes => {
      const type = String(upstreamRes.headers['content-type'] ?? '')
      const status = upstreamRes.statusCode ?? 502
      const outgoing = []
      for (let i = 0; i < upstreamRes.rawHeaders.length; i += 2) {
        const lower = upstreamRes.rawHeaders[i].toLowerCase()
        if (HOP_BY_HOP.has(lower) || lower.startsWith('mf-')) continue
        outgoing.push(upstreamRes.rawHeaders[i], upstreamRes.rawHeaders[i + 1])
      }
      // Hono 的错误都是 JSON 信封；运行时自己的 500 可能带堆栈，换成通用信封。
      if (status >= 500 && !type.startsWith('application/json') && !type.startsWith('text/event-stream')) {
        counters.errors++
        upstreamRes.resume()
        log(`proxy ${req.method} ${routeClass(path)} ${status} runtime-error ${Date.now() - started}ms`)
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(GENERIC_500)
        return
      }
      if (status >= 500) {
        counters.errors++
        log(`proxy ${req.method} ${routeClass(path)} ${status} trace=${upstreamRes.headers['x-trace-id'] ?? '-'} ${Date.now() - started}ms`)
      }
      // Pages 对 /index.html、/foo.html 这类规范化跳转返回 308，Workers 资源服务返回 307，这里对齐 Pages。
      const pagesRedirect = status === 307 && !path.startsWith('/api/') && (req.method === 'GET' || req.method === 'HEAD')
      res.writeHead(pagesRedirect ? 308 : status, pagesRedirect ? 'Permanent Redirect' : upstreamRes.statusMessage, outgoing)
      if (type.startsWith('text/event-stream')) {
        // 不缓冲：先把响应头送出，之后每个分块立即写出。
        counters.sse++
        streams.add(res)
        res.once('close', () => { counters.sse--; streams.delete(res) })
        res.socket?.setNoDelay(true)
        res.flushHeaders()
      }
      pipeline(upstreamRes, res, () => {})
    })
    pipeline(req, proxied, () => {})
  }

  const server = tls ? https.createServer(tls, handle) : http.createServer(handle)
  // Caddy 的上游空闲连接默认保留 2 分钟；这里保持更久，避免复用到刚被关闭的连接。
  server.keepAliveTimeout = 130_000
  server.headersTimeout = 135_000
  server.requestTimeout = 0

  const ready = (async () => {
    upstream = await mf.ready
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => { server.off('error', reject); resolve() })
    })
    const address = server.address()
    const shown = address.family === 'IPv6' ? `[${address.address}]` : address.address
    return new URL(`${tls ? 'https' : 'http'}://${shown}:${address.port}`)
  })()

  /** 停止接收新连接，断开订阅流（客户端会带游标重连），给进行中的请求最多 graceMs 收尾。 */
  async function dispose({ graceMs = 5000 } = {}) {
    closing = true
    for (const res of streams) res.destroy()
    const closed = new Promise(resolve => server.close(() => resolve()))
    server.closeIdleConnections?.()
    const timer = setTimeout(() => server.closeAllConnections?.(), graceMs)
    await closed
    clearTimeout(timer)
    agent.destroy()
    await mf.dispose()
  }

  return { ready, dispose, counters, miniflare: mf }
}
