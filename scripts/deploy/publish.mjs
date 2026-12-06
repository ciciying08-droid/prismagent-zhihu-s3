import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { buildPages } from '../build-pages.mjs'
import { account, checkConfig, manifest, project, readSecrets, routes, withEnvFile, worker } from './preflight.mjs'
import { isolatedEnv, runChild } from './process.mjs'
import { repoRoot } from './paths.mjs'

export async function deployment({ scratch, commit, environment, file, publish }, {
  root = repoRoot, exec, fetchProject = fetch, build = buildPages,
} = {}) {
  const env = isolatedEnv(null, scratch)
  const options = { cwd: root, env }
  const emptyEnvFile = join(scratch, 'empty.env')
  writeFileSync(emptyEnvFile, '', { flag: 'wx' })
  const run = withEnvFile(emptyEnvFile, exec)
  if (publish && !file) throw new Error('Preview publication requires a local Secrets audit file')
  const secrets = readSecrets(file)
  if (publish && (!commit || environment !== 'preview')) throw new Error('Preview only')
  checkConfig(root, environment)
  const workerDir = join(scratch, 'worker')
  mkdirSync(workerDir)
  const flags = ['--config', join(root, 'worker/wrangler.jsonc'), '--env', environment]
  await runChild('npm', ['run', 'build', '-w', '@prism/shared'], options)
  await runChild(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '--noEmit', '-p', 'worker/tsconfig.json'], options)
  await run(['deploy', ...flags, '--dry-run', '--outdir', workerDir], options)
  // Wrangler's outdir includes a dated README and an absolute sourceRoot. Prepare the map in its
  // final project-relative wire format before scanning, so --no-bundle serializes identical bytes.
  rmSync(join(workerDir, 'README.md'), { force: true })
  const mapPath = join(workerDir, 'index.js.map')
  const mapEntry = lstatSync(mapPath, { throwIfNoEntry: false })
  if (mapEntry) {
    if (!mapEntry.isFile()) throw new Error('Unexpected Worker source map')
    const map = JSON.parse(readFileSync(mapPath, 'utf8'))
    const from = pathToFileURL((map.sourceRoot || workerDir) + '/')
    map.sources = map.sources.map(source => {
      const url = new URL(source, from)
      if (url.protocol !== 'file:') return url.href
      const name = relative(root, fileURLToPath(url))
      if (name.startsWith('../')) throw new Error('Worker source map references an external file')
      return name
    })
    delete map.sourceRoot
    map.file = 'index.js'
    writeFileSync(mapPath, JSON.stringify(map))
  }
  await build(environment, { env, emptyEnvFile, exec })
  const pages = join(root, 'pages')
  const dist = join(pages, 'dist')
  const token = publish ? process.env.CLOUDFLARE_API_TOKEN : undefined
  if (token) secrets.push(token)
  const entry = join(workerDir, 'index.js')
  const hashes = () => ({ workerManifest: manifest(workerDir, secrets), pages: manifest(dist, secrets),
    worker: createHash('sha256').update(readFileSync(entry)).digest('hex') })
  const checked = hashes()
  if (!isDeepStrictEqual(JSON.parse(readFileSync(join(dist, '_routes.json'))), routes)) throw new Error('Invalid Pages routes')
  if (!publish) return { checked }
  if (!token) throw new Error('Cloudflare authorization required')
  const auth = { ...env, CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token }
  const response = await fetchProject('https://api.cloudflare.com/client/v4/accounts/' + account + '/pages/projects/' + project,
    { headers: { authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(30_000) })
  const body = await response.json()
  if (!response.ok || !body.success || body.result?.production_branch !== 'main') throw new Error('Unexpected Pages production branch')
  const log = await run(['deploy', entry, '--no-bundle', '--name', worker, ...flags], { cwd: root, env: auth })
  const version = /Current Version ID:\s*([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})\b/i.exec(log)?.[1]
  if (!version) throw new Error('Missing Worker version')
  // The custom domain serves main, which mirrors this preview until formal launch.
  for (const branch of ['preview', 'main']) {
    await run(['pages', 'deploy', dist, '--no-bundle', '--force', '--project-name', project,
      '--branch', branch, '--commit-hash', commit], { cwd: pages, env: auth })
  }
  if (!isDeepStrictEqual(checked, hashes())) throw new Error('Deployment output changed')
  return { commit, version, checked }
}
