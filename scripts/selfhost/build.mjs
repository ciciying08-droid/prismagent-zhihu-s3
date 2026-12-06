// 在本机组装自托管发布包。Worker 与 Pages 产物沿用 Cloudflare 预览发布的同一条构建与预检流程
// （scripts/deploy/publish.mjs 的 deployment，publish=false），再加上运行清单、运行器和服务器脚本。
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, realpathSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { manifest as scanForSecrets, routes as expectedRoutes } from '../deploy/preflight.mjs'

// DO 的 SQLite 文件按「Worker 名-类名」分目录保存。这个名字一旦上线就不能再改，否则旧数据会读不到。
export const SELFHOST_WORKER_NAME = 'prismagent-selfhost'
export const RUNNER_FILES = ['runtime.mjs', 'server.mjs', 'backup.mjs', 'package.json', 'package-lock.json']
export const DEPLOY_FILES = ['remote.sh', 'prismagent.service', 'prismagent-backup.service', 'prismagent-backup.timer', 'Caddyfile.prism']

/** 从 wrangler 配置生成运行清单：变量、DO 绑定、兼容日期都以预览环境为准。 */
export function selfHostManifest(root, commit) {
  const require = createRequire(join(root, 'worker/package.json'))
  const { experimental_readRawConfig: readRawConfig } = require('wrangler')
  const { rawConfig: worker } = readRawConfig({ config: join(root, 'worker/wrangler.jsonc') })
  const { rawConfig: pages } = readRawConfig({ config: join(root, 'pages/wrangler.jsonc') })
  const preview = worker.env.preview
  const service = pages.env.production.services
  if (service?.length !== 1 || service[0].binding !== 'API_WORKER' || service[0].service !== preview.name) {
    throw new Error('Unexpected Pages service binding')
  }
  return {
    schema: 1,
    commit,
    worker: {
      name: SELFHOST_WORKER_NAME,
      compatibilityDate: worker.compatibility_date,
      compatibilityFlags: worker.compatibility_flags,
      vars: preview.vars,
      secrets: preview.secrets.required,
      durableObjects: preview.durable_objects.bindings.map(b => ({ name: b.name, className: b.class_name })),
    },
    pages: { compatibilityDate: pages.compatibility_date, serviceBinding: 'API_WORKER', routes: expectedRoutes },
  }
}

export function lockHash(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 16)
}

/** 把已构建的 Worker（含 SQL 迁移）、Pages 产物和运行器拷进 out。返回清单。 */
export function assembleRelease({ root, workerDir, pagesDist, commit, out, secrets = [] }) {
  const manifest = selfHostManifest(root, commit)
  if (!isDeepStrictEqual(JSON.parse(readFileSync(join(pagesDist, '_routes.json'), 'utf8')), expectedRoutes)) throw new Error('Invalid Pages routes')
  mkdirSync(join(out, 'worker'), { recursive: true })
  const workerFiles = readdirSync(workerDir).filter(name => name === 'index.js' || name.endsWith('.sql'))
  if (!workerFiles.includes('index.js')) throw new Error('Missing Worker bundle')
  for (const name of workerFiles) cpSync(join(workerDir, name), join(out, 'worker', name))
  // Pages 的 _worker.js 和 _routes.json 不对外提供，单独放在 pages-worker/。
  cpSync(pagesDist, join(out, 'pages'), { recursive: true, filter: src => !['_worker.js', '_routes.json'].includes(relative(pagesDist, src)) })
  mkdirSync(join(out, 'pages-worker'))
  for (const name of ['_worker.js', '_routes.json']) cpSync(join(pagesDist, name), join(out, 'pages-worker', name))
  manifest.pages.notFoundHandling = existsSync(join(pagesDist, '404.html')) ? '404-page' : 'single-page-application'
  const self = join(root, 'scripts/selfhost')
  mkdirSync(join(out, 'runner'))
  for (const name of RUNNER_FILES) cpSync(join(self, name), join(out, 'runner', name))
  mkdirSync(join(out, 'deploy'))
  for (const name of DEPLOY_FILES) cpSync(join(self, 'deploy', name), join(out, 'deploy', name))
  manifest.runnerLock = lockHash(join(out, 'runner/package-lock.json'))
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  // 与 Cloudflare 发布同一道检查：产物里不得出现任何密钥值。
  manifest.contentHash = scanForSecrets(out, secrets)
  return manifest
}

/** 打成 tar.gz。按名称排序、统一属主和时间，便于比对。 */
export function packRelease(dir, tarball) {
  const files = []
  const walk = rel => {
    for (const name of readdirSync(join(dir, rel)).sort()) {
      const path = rel ? rel + '/' + name : name
      if (statSync(join(dir, path)).isDirectory()) walk(path)
      else files.push(path)
    }
  }
  walk('')
  const gnu = (() => { try { return execFileSync('tar', ['--version'], { encoding: 'utf8' }).includes('GNU') } catch { return false } })()
  const args = gnu
    ? ['--owner=0', '--group=0', '--numeric-owner', '--mtime=@0', '-czf', tarball, '-C', dir, '--', ...files]
    : ['--uid', '0', '--gid', '0', '--no-xattrs', '--no-acls', '--no-mac-metadata', '--format', 'ustar', '-czf', tarball, '-C', dir, '--', ...files]
  execFileSync('tar', args, { stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, COPYFILE_DISABLE: '1' } })
  return createHash('sha256').update(readFileSync(tarball)).digest('hex')
}

/** 发布名：UTC 时间加 12 位提交号，例如 20261205T013000Z-ef88d95abcde。 */
export function releaseName(commit, now = new Date()) {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('Invalid commit')
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z') + '-' + commit.slice(0, 12)
}

/**
 * 从 HEAD 的干净导出构建发布包。与 scripts/deploy/run.mjs 一样，先用 stageCommit 导出已提交文件并 npm ci，
 * 再在导出目录里启动子进程，让 deployment(publish=false) 的配置预检、Worker dry-run 打包和 Pages 组装
 * 全部作用于导出目录。未提交的改动不会进入发布包。
 */
export async function buildRelease({ scratch, secretsFile, now = new Date() }) {
  const { stageCommit } = await import('../deploy/stage.mjs')
  const { runChild } = await import('../deploy/process.mjs')
  const { root, commit, env } = await stageCommit(repoRootOf(), scratch)
  const entry = `import { buildStaged } from './scripts/selfhost/build.mjs'
    console.log(JSON.stringify(await buildStaged(JSON.parse(process.argv[1]))))`
  const output = await runChild(process.execPath, ['--input-type=module', '-e', entry,
    JSON.stringify({ scratch, commit, secretsFile, now: now.toISOString() })], { cwd: root, env, label: 'Release build' })
  return JSON.parse(output.trim().split('\n').at(-1))
}

/** 在导出目录内执行（见 buildRelease）。 */
export async function buildStaged({ scratch, commit, secretsFile, now }) {
  const { deployment } = await import('../deploy/publish.mjs')
  const { readSecrets } = await import('../deploy/preflight.mjs')
  const root = repoRootOf()
  await deployment({ scratch, commit, environment: 'preview', publish: false, file: secretsFile })
  const name = releaseName(commit, new Date(now))
  const out = join(scratch, 'release')
  const manifest = assembleRelease({ root, workerDir: join(scratch, 'worker'), pagesDist: join(root, 'pages/dist'), commit, out,
    secrets: readSecrets(secretsFile) })
  const tarball = join(scratch, name + '.tar.gz')
  const sha256 = packRelease(out, tarball)
  return { name, commit, tarball, sha256, releaseDir: out, contentHash: manifest.contentHash }
}

function repoRootOf() {
  return realpathSync.native(join(import.meta.dirname, '../..'))
}
