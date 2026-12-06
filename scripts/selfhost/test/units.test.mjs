import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { experimental_readRawConfig as readRawConfig } from 'wrangler'
import { selfHostManifest, SELFHOST_WORKER_NAME } from '../build.mjs'
import { forwardHeaders, rightmostForwardedIp, routeClass, sanitizeRuntimeLog, SECRET_NAMES } from '../runtime.mjs'
import { loadSecrets, parsePort, upstreamVars } from '../server.mjs'
import { root } from './harness.mjs'

const headerMap = raw => {
  const map = {}
  for (let i = 0; i < raw.length; i += 2) map[raw[i].toLowerCase()] = raw[i + 1]
  return map
}

test('client IP and scheme come from X-Forwarded-* only when the peer is loopback (Caddy)', () => {
  const raw = ['Host', 'prism.dayjufen.top', 'X-Forwarded-For', '198.51.100.9, 203.0.113.7', 'X-Forwarded-Proto', 'https',
    'CF-Connecting-IP', '1.1.1.1', 'MF-Original-URL', 'http://evil/', 'MF-Route-Override', 'x', 'cf-ray', 'abc',
    'X-Real-IP', '9.9.9.9', 'Forwarded', 'for=8.8.8.8', 'Connection', 'keep-alive', 'Cookie', 'a=b']
  for (const peer of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    const { headers, client, proto } = forwardHeaders(raw, peer)
    const map = headerMap(headers)
    assert.equal(client, '203.0.113.7')
    assert.equal(proto, 'https')
    assert.equal(map['cf-connecting-ip'], '203.0.113.7')
    assert.equal(map['x-forwarded-for'], '203.0.113.7')
    assert.equal(map['x-forwarded-proto'], 'https')
    assert.equal(map.host, 'prism.dayjufen.top')
    assert.equal(map.cookie, 'a=b')
    for (const dropped of ['mf-original-url', 'mf-route-override', 'cf-ray', 'x-real-ip', 'forwarded', 'connection']) assert.equal(map[dropped], undefined, dropped)
    assert.equal(map['mf-disable-pretty-error'], 'true')
  }
  const remote = forwardHeaders(raw, '192.0.2.10')
  assert.equal(remote.client, '192.0.2.10')
  assert.equal(remote.proto, 'http')
  assert.equal(headerMap(remote.headers)['cf-connecting-ip'], '192.0.2.10')
})

test('public origin pins the URL the Worker sees; TLS mode defaults to https', () => {
  const pinned = headerMap(forwardHeaders(['Host', 'evil.example', 'X-Forwarded-Proto', 'http'], '127.0.0.1', { publicOrigin: 'https://prism.dayjufen.top' }).headers)
  assert.equal(pinned.host, 'prism.dayjufen.top')
  assert.equal(pinned['x-forwarded-proto'], 'https')
  assert.equal(forwardHeaders(['Host', '127.0.0.1:1'], '127.0.0.1', { defaultProto: 'https' }).proto, 'https')
  assert.equal(forwardHeaders(['Host', '127.0.0.1:1', 'X-Forwarded-Proto', 'gopher'], '127.0.0.1').proto, 'http')
})

test('forwarded-for parsing ignores junk and keeps the hop nearest to us', () => {
  assert.equal(rightmostForwardedIp('1.2.3.4, unknown'), '1.2.3.4')
  assert.equal(rightmostForwardedIp('[2001:db8::1]'), '2001:db8::1')
  assert.equal(rightmostForwardedIp('garbage'), null)
  assert.equal(rightmostForwardedIp(undefined), null)
})

test('logs keep route classes and error class names only', () => {
  assert.equal(routeClass('/api/matters/0192f3a4-1111-7222-8333-444455556666/events?since=3'), '/api/matters/:id/events')
  assert.equal(routeClass('/v21/abc.js'), '/v21/*')
  assert.equal(routeClass('/m/x/chat'), '/<static>')
  assert.equal(sanitizeRuntimeLog('error', 'Uncaught TypeError: cannot read 我的私密问题'), 'runtime error TypeError')
  assert.equal(sanitizeRuntimeLog('info', '用户原话：我该不该读研'), 'runtime info (message suppressed)')
  assert.equal(sanitizeRuntimeLog('warn', 'metrics: v2 metric count conflicts 2'), 'metrics: v2 metric count conflicts 2')
})

test('server configuration parsing', () => {
  assert.equal(parsePort(undefined), 8788)
  assert.equal(parsePort('9000'), 9000)
  assert.throws(() => parsePort('70000'))
  assert.throws(() => parsePort('80a'))
  assert.deepEqual(upstreamVars(undefined), {})
  assert.deepEqual(upstreamVars('live'), {})
  assert.deepEqual(upstreamVars('fake'), { MODEL_MODE: 'fake', ZHIHU_MODE: 'fake' })
  assert.throws(() => upstreamVars('replay'))
})

test('secrets come from the environment or a credential file, are complete, and leave the environment', () => {
  const fromEnv = Object.fromEntries(SECRET_NAMES.map(n => [n, 'e-' + n]))
  assert.equal(loadSecrets(fromEnv).ZHIHU_ACCESS_SECRET, 'e-ZHIHU_ACCESS_SECRET')
  assert.deepEqual(Object.keys(fromEnv), [])
  const dir = mkdtempSync(join(tmpdir(), 'prism-cred-'))
  try {
    writeFileSync(join(dir, 'secrets'), SECRET_NAMES.map(n => `${n}='v-${n}'`).join('\n') + '\nOTHER=x\n', { mode: 0o600 })
    const env = { CREDENTIALS_DIRECTORY: dir, SESSION_HMAC_KEY: 'stale' }
    const secrets = loadSecrets(env)
    assert.deepEqual(Object.keys(secrets), SECRET_NAMES)
    assert.equal(secrets.ADMIN_TOKEN, 'v-ADMIN_TOKEN')
    assert.equal(env.SESSION_HMAC_KEY, undefined)
    writeFileSync(join(dir, 'secrets'), 'SESSION_HMAC_KEY=a\n')
    assert.throws(() => loadSecrets({ CREDENTIALS_DIRECTORY: dir }), /^Error: Missing secrets: ADMIN_TOKEN, DEEPSEEK_API_KEY, ZHIHU_ACCESS_SECRET, MODEL_CREDENTIAL_KEY$/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('manifest mirrors the Cloudflare preview Worker: vars, secrets, DO classes and a stable storage name', () => {
  const manifest = selfHostManifest(root, 'a'.repeat(40))
  const { rawConfig } = readRawConfig({ config: join(root, 'worker/wrangler.jsonc') })
  const preview = rawConfig.env.preview
  assert.deepEqual(manifest.worker.vars, preview.vars)
  assert.deepEqual(manifest.worker.vars, { PREVIEW_PITR: '1', PREVIEW_TEST_INVITES: '1', MODEL_MODE: 'live', ZHIHU_MODE: 'live', DAILY_BUDGET_CNY: '30' })
  assert.deepEqual(manifest.worker.secrets, SECRET_NAMES)
  assert.deepEqual(manifest.worker.durableObjects.map(b => b.className), ['VisitorDO', 'MatterDO', 'PiRunDO', 'MetricsDO'])
  assert.equal(manifest.worker.name, SELFHOST_WORKER_NAME)
  assert.equal(manifest.worker.compatibilityDate, rawConfig.compatibility_date)
  assert.deepEqual(manifest.worker.compatibilityFlags, rawConfig.compatibility_flags)
})

test('runner dependency pins the same miniflare as the root lockfile', () => {
  const runner = JSON.parse(readFileSync(join(root, 'scripts/selfhost/package.json'), 'utf8'))
  const rootLock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).packages
  const runnerLock = JSON.parse(readFileSync(join(root, 'scripts/selfhost/package-lock.json'), 'utf8')).packages
  assert.equal(runner.dependencies.miniflare, rootLock['node_modules/miniflare'].version)
  for (const [path, entry] of Object.entries(runnerLock)) {
    if (!path) continue
    const name = path.split('node_modules/').at(-1)
    const match = Object.entries(rootLock).find(([p]) => p.split('node_modules/').at(-1) === name && rootLock[p].version === entry.version)
    assert.ok(match, `${name}@${entry.version} is not in the root lockfile`)
  }
  assert.ok(runnerLock['node_modules/@cloudflare/workerd-linux-64'], 'linux x64 workerd is locked')
})

test('systemd unit runs as a dedicated user with restart, memory cap and credentials', () => {
  const unit = readFileSync(join(root, 'scripts/selfhost/deploy/prismagent.service'), 'utf8')
  for (const line of ['User=prismagent', 'Restart=always', 'MemoryMax=', 'EnvironmentFile=/etc/prismagent/secrets.env',
    'StandardOutput=journal', 'ProtectSystem=strict', 'NoNewPrivileges=yes']) assert.match(unit, new RegExp('^' + line, 'm'), line)
  assert.doesNotMatch(unit, /^Environment=.*(KEY|TOKEN|SECRET)/m)
  // MemoryHigh 节流会让运行器卡住而不是重启（见 self-host.md 内存一节）
  assert.doesNotMatch(unit, /^MemoryHigh=/m)
  const caddy = readFileSync(join(root, 'scripts/selfhost/deploy/Caddyfile.prism'), 'utf8')
  assert.match(caddy, /^prism\.dayjufen\.top \{/m)
  assert.match(caddy, /reverse_proxy 127\.0\.0\.1:8788/)
  assert.match(caddy, /flush_interval -1/)
  assert.match(caddy, /disable_http_challenge/)
  assert.doesNotMatch(caddy, /^\s*encode\b/m)
})
