import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { actionPlan, deployPlan, parseOptions } from '../deploy.mjs'
import { root } from './harness.mjs'

const b64 = () => randomBytes(32).toString('base64')
const host = ['--host', 'deploy@example.com']

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'prism-deploy-dry-'))
  const values = { SESSION_HMAC_KEY: b64(), ADMIN_TOKEN: b64(), DEEPSEEK_API_KEY: 'fixture-dry-run-' + b64().slice(0, 12),
    ZHIHU_ACCESS_SECRET: 'zh-dry-run-' + b64().slice(0, 12), MODEL_CREDENTIAL_KEY: b64() }
  const secrets = join(dir, 'preview.secrets.env')
  writeFileSync(secrets, Object.entries(values).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 })
  // ssh 换成会留下痕迹的假程序：dry-run 一旦真的连服务器，测试就能发现。
  const bin = join(dir, 'bin')
  const marker = join(dir, 'ssh-called')
  spawnSync('mkdir', [bin])
  writeFileSync(join(bin, 'ssh'), `#!/bin/sh\ntouch '${marker}'\nexit 99\n`, { mode: 0o755 })
  return { dir, values, secrets, marker, env: { ...process.env, PATH: bin + ':' + process.env.PATH } }
}

const deploy = (args, env) => spawnSync(process.execPath, ['scripts/selfhost/deploy.mjs', ...args], { cwd: root, env, encoding: 'utf8' })

test('dry-run prints every remote command for a first deployment and never connects or reveals secrets', () => {
  const f = fixture()
  try {
    const run = deploy([...host, '--key', join(f.dir, 'server_ed25519'), '--secrets-file', f.secrets, '--dry-run'], f.env)
    assert.equal(run.status, 0, run.stderr)
    assert.equal(existsSync(f.marker), false, 'ssh must not run in dry-run')
    const out = run.stdout
    const name = /发布名 (\d{8}T\d{6}Z-[0-9a-f]{12})/.exec(out)[1]
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim()
    assert.equal(name.slice(-12), head.slice(0, 12))
    const steps = ['bash -l -s -- probe', 'cat > ~/.prismagent-deploy/' + name + '/release.tar.gz', 'remote.sh bootstrap', 'remote.sh secrets',
      'remote.sh configure --port 8788 --public-origin https://prism.dayjufen.top', `remote.sh unpack ~/.prismagent-deploy/${name}/release.tar.gz ${name} --registry https://registry.npmmirror.com`,
      `remote.sh install-units ${name}`, `remote.sh activate ${name}`, `rm -rf ~/.prismagent-deploy/${name}`]
    let at = 0
    for (const step of steps) {
      const index = out.indexOf(step, at)
      assert.ok(index >= at, 'missing or out of order: ' + step)
      at = index
    }
    assert.match(out, /IdentitiesOnly=yes/)
    for (const value of Object.values(f.values)) assert.ok(!out.includes(value) && !run.stderr.includes(value), 'secret value printed')
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('dry-run for a routine release omits the secrets step; fake upstream and custom ports are passed through', () => {
  const f = fixture()
  try {
    const run = deploy([...host, '--dry-run', '--ssh-port', '2222', '--app-port', '18788', '--upstream-mode', 'fake',
      '--registry', 'https://registry.npmjs.org'], f.env)
    assert.equal(run.status, 0, run.stderr)
    assert.doesNotMatch(run.stdout, /remote\.sh secrets/)
    assert.match(run.stdout, /-p 2222 /)
    assert.match(run.stdout, /configure --port 18788 --public-origin https:\/\/prism\.dayjufen\.top --upstream-mode fake/)
    assert.match(run.stdout, /--registry https:\/\/registry\.npmjs\.org/)
    assert.equal(existsSync(f.marker), false)
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('operations dry-run targets the installed script', () => {
  const f = fixture()
  try {
    for (const action of ['rollback', 'status', 'backup']) {
      const run = deploy([...host, '--' + action, '--dry-run'], f.env)
      assert.equal(run.status, 0, run.stderr)
      assert.match(run.stdout, new RegExp('sudo -n bash /opt/prismagent/current/deploy/remote\\.sh ' + action))
    }
    assert.equal(existsSync(f.marker), false)
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('unsafe or invalid inputs stop before anything runs', () => {
  const f = fixture()
  try {
    chmodSync(f.secrets, 0o644)
    const open = deploy([...host, '--secrets-file', f.secrets, '--dry-run'], f.env)
    assert.notEqual(open.status, 0)
    assert.match(open.stderr, /chmod 600/)
    chmodSync(f.secrets, 0o600)
    writeFileSync(f.secrets, 'SESSION_HMAC_KEY=short\n', { mode: 0o600 })
    assert.notEqual(deploy([...host, '--secrets-file', f.secrets, '--dry-run'], f.env).status, 0)
    for (const args of [['--host', 'root;rm -rf /@x', '--dry-run'], [...host, '--registry', 'http://x', '--dry-run'],
      [...host, '--upstream-mode', 'replay', '--dry-run'], [...host, '--rollback', '--backup', '--dry-run'], [...host, '--bogus']]) {
      const run = deploy(args, f.env)
      assert.notEqual(run.status, 0, args.join(' '))
    }
    assert.equal(existsSync(f.marker), false)
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test('plan builders validate names and quote server paths', () => {
  const options = parseOptions([...host])
  assert.throws(() => deployPlan({ ...options, name: '../../etc', secrets: false }))
  const plan = deployPlan({ ...options, name: '20261205T010203Z-0123456789ab', secrets: true, node: '/home/admin/.nvm/versions/node/v22.22.0/bin/node', npm: "/odd path/npm-cli.js" })
  assert.equal(plan.filter(step => step.stdin === 'secrets').length, 1)
  assert.match(plan.find(step => step.command.includes('bootstrap')).command, /--npm '\/odd path\/npm-cli\.js'/)
  assert.deepEqual(actionPlan('status').map(step => step.command), ['sudo -n bash /opt/prismagent/current/deploy/remote.sh status'])
})
