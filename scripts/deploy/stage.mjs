import { execFileSync } from 'node:child_process'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isolatedEnv, runChild } from './process.mjs'

// Export raw blobs. Git checkout filters, replace refs, local packages and untracked files have no role.
export async function stageCommit(repo, scratch, install = runChild) {
  const env = isolatedEnv(null, scratch)
  const git = args => execFileSync('/usr/bin/git', ['--no-replace-objects', ...args], {
    cwd: repo, env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024,
  })
  const commit = git(['rev-parse', '--verify', 'HEAD^{commit}']).toString().trim()
  const root = join(realpathSync.native(scratch), 'source')
  mkdirSync(root)
  for (const line of git(['ls-tree', '-rz', commit]).toString().split('\0').slice(0, -1)) {
    const entry = /^(100644|100755) blob ([0-9a-f]+)\t([\s\S]+)$/.exec(line)
    if (!entry) throw new Error('Deployment requires regular committed files')
    const [, mode, oid, name] = entry
    const path = join(root, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, git(['cat-file', 'blob', oid]), { mode: parseInt(mode, 8), flag: 'wx' })
  }
  await install('npm', ['ci', '--no-audit', '--no-fund'], { cwd: root, env, label: 'Locked dependency installation' })
  return { root, commit, env }
}
