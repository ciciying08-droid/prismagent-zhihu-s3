// 测试用：从当前构建产物（npm run build 与 node scripts/build-pages.mjs 之后的 worker/dist、pages/dist）
// 组装一个自托管发布目录，再用生产运行器启动。全部使用假上游，不需要任何真实密钥。
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assembleRelease } from '../build.mjs'
import { startSelfHost } from '../runtime.mjs'

export const root = join(import.meta.dirname, '../../..')
export const TEST_ADMIN = 'local-test-admin'

export function testSecrets() {
  return { SESSION_HMAC_KEY: 'local-test-session', ADMIN_TOKEN: TEST_ADMIN, DEEPSEEK_API_KEY: 'unused-local-placeholder',
    ZHIHU_ACCESS_SECRET: 'unused-local-placeholder', MODEL_CREDENTIAL_KEY: randomBytes(32).toString('base64') }
}

export function assembleTestRelease(dir = mkdtempSync(join(tmpdir(), 'prism-selfhost-release-'))) {
  rmSync(dir, { recursive: true, force: true })
  assembleRelease({ root, workerDir: join(root, 'worker/dist'), pagesDist: join(root, 'pages/dist'), commit: 'f'.repeat(40), out: dir })
  // 服务器上 runner/node_modules 指向按锁文件安装的依赖；本地直接借用根目录的同版本 miniflare。
  symlinkSync(join(root, 'node_modules'), join(dir, 'runner/node_modules'))
  return dir
}

/** 本机自签证书，只给 WebKit 的 Secure Cookie 用例。 */
function selfSignedCert() {
  const dir = mkdtempSync(join(tmpdir(), 'prism-selfhost-tls-'))
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')], { stdio: 'ignore' })
    return { key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

/**
 * 与 worker/test/e2e/local-preview.mjs 的 startLocalPreview 同形：返回 { ready, dispose }。
 * modelMode 为 fake 时上游走假实现；outboundService 拦截一切外发请求。
 */
export function startSelfHostPreview(modelMode, outboundService, { https = false, dataDir } = {}) {
  const releaseDir = assembleTestRelease()
  const data = dataDir ?? mkdtempSync(join(tmpdir(), 'prism-selfhost-data-'))
  const runtime = startSelfHost({ releaseDir, dataDir: data, port: 0, secrets: testSecrets(), outboundService,
    vars: { MODEL_MODE: modelMode, ZHIHU_MODE: modelMode }, tls: https ? selfSignedCert() : undefined })
  return {
    ready: runtime.ready,
    counters: runtime.counters,
    async dispose() {
      try { await runtime.dispose() } finally {
        rmSync(releaseDir, { recursive: true, force: true })
        if (!dataDir) rmSync(data, { recursive: true, force: true })
      }
    },
  }
}

/** 以生产入口 server.mjs 起一个子进程（密钥走文件，假上游），用于重启、持久化和日志检查。 */
export function spawnServer(releaseDir, dataDir, { port = 0, secretsFile, extraEnv = {} } = {}) {
  const child = spawn(process.execPath, ['--max-semi-space-size=1', '--max-old-space-size=128', join(releaseDir, 'runner/server.mjs')], {
    env: { PATH: process.env.PATH, PRISM_PORT: String(port), PRISM_DATA_DIR: dataDir, PRISM_SECRETS_FILE: secretsFile,
      PRISM_UPSTREAM_MODE: 'fake', PRISM_STATS_MINUTES: '0', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const lines = []
  let buffer = ''
  const onData = chunk => {
    buffer += chunk
    const parts = buffer.split('\n')
    buffer = parts.pop()
    lines.push(...parts)
  }
  child.stdout.setEncoding('utf8').on('data', onData)
  child.stderr.setEncoding('utf8').on('data', onData)
  const ready = new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      const line = lines.find(l => / ready /.test(l))
      if (line) { clearInterval(timer); resolve(new URL('http://' + /listen=(\S+)/.exec(line)[1])) }
    }, 50)
    child.once('exit', code => { clearInterval(timer); reject(new Error('server exited ' + code + '\n' + lines.join('\n'))) })
  })
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
  return { child, ready, lines, exited, async stop(signal = 'SIGTERM') { child.kill(signal); return exited } }
}

export function writeSecretsFile(dir, secrets = testSecrets()) {
  const file = join(dir, 'secrets.env')
  writeFileSync(file, Object.entries(secrets).map(([k, v]) => `${k}='${v}'`).join('\n') + '\n', { mode: 0o600 })
  return file
}
