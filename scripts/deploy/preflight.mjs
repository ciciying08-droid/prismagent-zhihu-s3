import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual, parseEnv } from 'node:util'
import { runChild } from './process.mjs'
import { repoRoot } from './paths.mjs'

const require = createRequire(join(repoRoot, 'worker/package.json'))
const pkg = require.resolve('wrangler/package.json')
const cli = join(dirname(pkg), require(pkg).bin.wrangler)
export const wrangler = (args, options) => runChild(process.execPath, [cli, ...args], { ...options, label: 'Wrangler ' + args[0] })
export const withEnvFile = (file, exec = wrangler) => (args, options) => exec([...args, '--env-file', file], options)

export const account = '2aa8dbc029d14d59387849eab32f3628'
export const project = 'prismagent'
export const worker = 'prismagent-api-preview'
const pagesServices = { preview: worker, production: worker }
const classes = ['VisitorDO', 'MatterDO', 'PiRunDO', 'MetricsDO']
const names = ['SESSION_HMAC_KEY', 'ADMIN_TOKEN', 'DEEPSEEK_API_KEY', 'ZHIHU_ACCESS_SECRET']
const secretNames = [...names, 'MODEL_CREDENTIAL_KEY']
export const routes = { version: 1, include: ['/api/*'], exclude: [] }

export function readSecrets(file) {
  if (!file) return []
  try {
    const source = readFileSync(file, 'utf8')
    const values = source.trimStart().startsWith('{') ? JSON.parse(source) : parseEnv(source)
    if (!isDeepStrictEqual(Object.keys(values).sort(), [...secretNames].sort())) throw 0
    const [session, admin, ...upstreams] = names.map(name => values[name])
    const encryption = values.MODEL_CREDENTIAL_KEY
    if (!encryption || Object.values(values).filter(value => value === encryption).length !== 1) throw 0
    for (const key of [session, admin, encryption]) {
      const bytes = Buffer.from(key, 'base64')
      if (bytes.length !== 32 || bytes.toString('base64') !== key) throw 0
    }
    if (session === admin || upstreams.some(key => typeof key !== 'string' || !key.trim() ||
        key.trim() === 'unset-preview-fake-mode')) throw 0
    return Object.values(values)
  } catch { throw new Error('Invalid deployment Secrets file') }
}

export function checkConfig(root, environment) {
  const { unstable_readConfig: read, unstable_defaultWranglerConfig: defaults } = require('wrangler')
  function check(dir, env, fields) {
    const path = join(root, dir, 'wrangler.jsonc')
    let config
    try {
      config = read({ ...(dir === 'pages' ? { script: path } : { config: path }), env },
        { hideWarnings: true, useRedirectIfAvailable: true })
    } catch { throw new Error('Invalid ' + dir + ' configuration') }
    const want = { ...defaults, configPath: path, userConfigPath: path, targetEnvironment: env,
      definedEnvironments: ['preview', 'production'], compatibility_date: '2026-11-26', ...fields }
    if (!isDeepStrictEqual(config, want)) throw new Error('Unexpected ' + dir + ' configuration')
  }

  check('worker', environment, { name: 'prismagent-api-' + environment, topLevelName: 'prismagent-api', main: join(root, 'worker/src/index.ts'),
    compatibility_flags: ['nodejs_compat'], workers_dev: false, preview_urls: false, observability: { enabled: false },
    rules: [{ type: 'Text', globs: ['**/*.sql'], fallthrough: false }],
    vars: { ...(environment === 'preview' ? { PREVIEW_PITR: '1', PREVIEW_TEST_INVITES: '1' } : {}), MODEL_MODE: 'live', ZHIHU_MODE: 'live', DAILY_BUDGET_CNY: '30' },
    secrets: { required: secretNames },
    durable_objects: { bindings: ['VISITORS', 'MATTERS', 'PI_RUNS', 'METRICS'].map((name, i) => ({ name, class_name: classes[i] })) },
    migrations: [{ tag: 'v1', new_sqlite_classes: classes }] })

  const pagesEnvironments = environment === 'preview' ? ['preview', 'production'] : [environment]
  for (const env of pagesEnvironments) {
    check('pages', env, { name: project + '-' + env, topLevelName: project, pages_build_output_dir: join(root, 'pages/dist'),
      services: [{ binding: 'API_WORKER', service: pagesServices[env] }], observability: undefined, secrets: undefined })
  }
}

// Encode boundaries unambiguously. Compare the scanned manifest after all uploads.
export function manifest(root, secrets) {
  const files = []
  const secretBytes = secrets.map(value => Buffer.from(value))
  function inspect(rel) {
    const path = join(root, rel)
    const stat = lstatSync(path)
    const check = bytes => {
      if (secretBytes.some(value => bytes.includes(value))) throw new Error('Secret in deployment output')
    }
    check(Buffer.from(rel))
    if (stat.isDirectory()) {
      for (const file of readdirSync(path).sort()) inspect(join(rel, file))
    } else {
      if (!stat.isFile()) throw new Error('Unexpected entry in deployment output')
      const bytes = readFileSync(path)
      check(bytes)
      files.push([rel, createHash('sha256').update(bytes).digest('hex')])
    }
  }
  inspect('')
  return createHash('sha256').update(JSON.stringify(files)).digest('hex')
}
