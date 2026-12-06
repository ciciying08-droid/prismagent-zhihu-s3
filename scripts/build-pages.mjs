import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { buildCompetitionPages } from './competition-pages.mjs'
import { dirname, join } from 'node:path'
import { makeTempDir, repoRoot as root } from './deploy/paths.mjs'
import { withEnvFile } from './deploy/preflight.mjs'
import { isolatedEnv } from './deploy/process.mjs'

/** 单独构建时在临时构建目录创建空 env 文件；部署流程传入本次演练共用的文件。 */
export async function buildPages(environment, {
  env = isolatedEnv(process.env, root), emptyEnvFile, exec, signal,
  dist = join(root, 'pages/dist'), config = join(root, 'pages/wrangler.jsonc'),
} = {}) {
  const pages = dirname(dist)
  const routes = JSON.parse(await readFile(join(pages, '_routes.json'), 'utf8'))
  assert.deepEqual(routes, { version: 1, include: ['/api/*'], exclude: [] }, 'Invalid Pages API routes')

  // Mirror the Pages project layout so Wrangler packages the candidate before it replaces dist.
  const stage = await makeTempDir(pages, '.build-')
  const output = join(stage, 'dist')
  try {
    await mkdir(output)
    const options = { cwd: root, signal }
    await buildCompetitionPages(root, output)
    for (const name of ['_worker.js', '_routes.json', '_headers']) await copyFile(join(pages, name), join(output, name))
    await copyFile(config, join(stage, 'wrangler.jsonc'))

    const bundle = join(stage, 'pages.bundle')
    if (!emptyEnvFile) {
      emptyEnvFile = join(stage, 'empty.env')
      await writeFile(emptyEnvFile, '', { mode: 0o600 })
    }
    const run = withEnvFile(emptyEnvFile, exec)
    await run(['pages', 'functions', 'build', '--project-directory', stage,
      '--build-metadata-path', join(stage, 'metadata.json'), '--outfile', bundle], {
      ...options, cwd: stage, env: { ...env, WRANGLER_SEND_METRICS: 'false', PAGES_ENVIRONMENT: environment },
    })
    assert.ok((await stat(bundle)).size > 0, 'Empty Pages Worker bundle')
    await rm(dist, { recursive: true, force: true })
    await rename(output, dist)
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  try {
    await buildPages('preview')
  } catch {
    console.error('Pages build failed')
    process.exitCode = 1
  }
}
