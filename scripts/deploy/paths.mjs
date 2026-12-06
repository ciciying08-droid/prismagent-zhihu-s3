import { realpathSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { join, sep } from 'node:path'

export const repoRoot = realpathSync.native(join(import.meta.dirname, '../..'))

export function resolveAuditFile(path, root, accountHome) {
  const file = realpathSync.native(path)
  const directory = join(realpathSync.native(accountHome), '.prismagent')
  const allowed = ['secrets.env','preview.secrets.env'].map(name=>join(directory,name))
  if (!allowed.includes(file) || file === root || file.startsWith(root + sep)) {
    throw new Error('Unexpected Secrets audit file')
  }
  return file
}

// 从真实父目录创建，返回值可直接用于子进程 cwd、配置路径和清理。
export function makeTempDir(parent, prefix) {
  return mkdtemp(join(realpathSync.native(parent), prefix))
}

export async function withTempDir(parent, prefix, work) {
  const path = await makeTempDir(parent, prefix)
  try {
    return await work(path)
  } finally {
    await rm(path, { recursive: true, force: true })
  }
}
