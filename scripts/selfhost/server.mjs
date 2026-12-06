// 生产启动入口，由 systemd 以 prismagent 用户运行，见 deploy/prismagent.service。
// 只监听 127.0.0.1；TLS、证书和公网入口交给 Caddy。
//
// 配置（均可省略）：
//   PRISM_PORT           默认 8788
//   PRISM_DATA_DIR       默认 /var/lib/prismagent，DO 的 SQLite 数据
//   PRISM_PUBLIC_ORIGIN  例如 https://prism.dayjufen.top；设置后 Worker 看到的 URL 固定为该源
//   PRISM_SECRETS_FILE   本地调试用。systemd 下由 EnvironmentFile 注入五个密钥变量（也支持 LoadCredential 的 $CREDENTIALS_DIRECTORY/secrets）
//   PRISM_STATS_MINUTES  定时输出内存与连接计数的间隔，默认 10，0 关闭
//   PRISM_UPSTREAM_MODE  只接受 fake：把 MODEL_MODE/ZHIHU_MODE 改为 fake，用于服务器上的演练；默认按发布清单（live）
import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { DEFAULT_DATA_DIR, DEFAULT_PORT, readManifest, SECRET_NAMES, startSelfHost } from './runtime.mjs'

const log = message => process.stdout.write(`prismagent ${message}\n`)

/** 只取五个约定的键，其余忽略；值不打印。 */
export function loadSecrets(env = process.env) {
  const file = env.CREDENTIALS_DIRECTORY ? join(env.CREDENTIALS_DIRECTORY, 'secrets') : env.PRISM_SECRETS_FILE
  const source = file ? parseEnv(readFileSync(file, 'utf8')) : env
  const secrets = Object.fromEntries(SECRET_NAMES.map(name => [name, source[name]]))
  const missing = SECRET_NAMES.filter(name => typeof secrets[name] !== 'string' || !secrets[name].trim())
  if (missing.length) throw new Error('Missing secrets: ' + missing.join(', '))
  for (const name of SECRET_NAMES) delete env[name]
  return secrets
}

export function parsePort(value) {
  if (value === undefined || value === '') return DEFAULT_PORT
  const port = Number(value)
  // 0 表示由系统分配，只用于本地测试。
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid PRISM_PORT')
  return port
}

export function upstreamVars(mode) {
  if (mode === undefined || mode === '' || mode === 'live') return {}
  if (mode === 'fake') return { MODEL_MODE: 'fake', ZHIHU_MODE: 'fake' }
  throw new Error('Invalid PRISM_UPSTREAM_MODE')
}

function rssOf(pid) {
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8')
    return Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0) * 1024
  } catch { return 0 }
}

/** workerd 是 Node 的子进程；Linux 下从 /proc 汇总，macOS 用 ps。 */
export function processTreeRss(pid = process.pid) {
  try {
    if (process.platform === 'linux') {
      const children = readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim().split(/\s+/).filter(Boolean)
      return rssOf(pid) + children.reduce((sum, child) => sum + processTreeRss(Number(child)), 0)
    }
    const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,rss='], { encoding: 'utf8' }).trim().split('\n').map(r => r.trim().split(/\s+/).map(Number))
    const tree = new Set([pid])
    for (let grown = true; grown;) {
      grown = false
      for (const [child, parent] of rows) if (tree.has(parent) && !tree.has(child)) { tree.add(child); grown = true }
    }
    return rows.filter(([child]) => tree.has(child)).reduce((sum, [, , rss]) => sum + rss * 1024, 0)
  } catch { return 0 }
}

async function main() {
  const releaseDir = dirname(dirname(fileURLToPath(import.meta.url)))
  const manifest = readManifest(releaseDir)
  const port = parsePort(process.env.PRISM_PORT)
  const dataDir = process.env.PRISM_DATA_DIR || DEFAULT_DATA_DIR
  const publicOrigin = process.env.PRISM_PUBLIC_ORIGIN || undefined
  if (publicOrigin && !/^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(publicOrigin)) throw new Error('Invalid PRISM_PUBLIC_ORIGIN')
  const vars = upstreamVars(process.env.PRISM_UPSTREAM_MODE)
  const secrets = loadSecrets()
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP']
  const existing = new Map(signals.map(signal => [signal, new Set(process.listeners(signal))]))
  const runtime = startSelfHost({ releaseDir, dataDir, port, secrets, publicOrigin, vars, log })
  // Miniflare 的退出钩子收到 SIGTERM 会立即 process.exit；换成下面的优雅停止（'exit' 钩子保留作兜底）。
  for (const signal of signals) for (const listener of process.listeners(signal)) if (!existing.get(signal).has(listener)) process.removeListener(signal, listener)
  const url = await runtime.ready
  log(`ready commit=${manifest.commit.slice(0, 12)} listen=${url.host} upstream=${vars.MODEL_MODE ?? manifest.worker.vars.MODEL_MODE} node=${process.version}`)

  const minutes = Number(process.env.PRISM_STATS_MINUTES ?? 10)
  const stats = () => {
    const mb = Math.round(processTreeRss() / 1048576)
    const { requests, errors, sse } = runtime.counters
    log(`stats rss_total_mb=${mb} heap_mb=${Math.round(process.memoryUsage().heapUsed / 1048576)} requests=${requests} errors=${errors} sse_open=${sse}`)
  }
  const timer = minutes > 0 ? setInterval(stats, minutes * 60_000) : undefined
  timer?.unref()

  let stopping = false
  const stop = async signal => {
    if (stopping) return
    stopping = true
    log(`stopping signal=${signal}`)
    clearInterval(timer)
    const force = setTimeout(() => process.exit(1), 15_000)
    force.unref()
    try { await runtime.dispose() } finally { log('stopped'); process.exit(0) }
  }
  process.on('SIGTERM', () => void stop('SIGTERM'))
  process.on('SIGINT', () => void stop('SIGINT'))
  process.on('SIGHUP', () => void stop('SIGHUP'))
  process.on('SIGUSR2', stats)
}

// 用真实路径比较：/tmp 与 /private/tmp 这类软链接下也能识别为入口。
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch(error => {
    // 只输出错误类别，不输出可能夹带配置值的消息正文。
    const safe = /^(Missing secrets: [A-Z_, ]+|Invalid [A-Za-z_ -]+)$/.test(error?.message ?? '') ? error.message : (error?.name ?? 'Error')
    // code / syscall 只是分类信息（例如 ENOENT open、ERR_RUNTIME_FAILURE），不含路径和内容。
    log('fatal ' + safe + (typeof error?.code === 'string' ? ' code=' + error.code : '') + (typeof error?.syscall === 'string' ? ' syscall=' + error.syscall : ''))
    process.exit(1)
  })
}
