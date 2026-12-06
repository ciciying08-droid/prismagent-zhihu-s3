// 备份快照的校验工具，由 deploy/remote.sh 调用：
//   node backup.mjs verify <快照目录>
// 快照在服务停止时整目录复制（见 remote.sh backup），这里逐个打开复制出来的 SQLite 文件做完整性检查。
// 只输出文件个数和结果，不输出表内容。
import { readdirSync, statSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

export function sqliteFiles(dir) {
  const found = []
  const walk = current => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name)
      if (statSync(path).isDirectory()) walk(path)
      else if (name.endsWith('.sqlite')) found.push(path)
    }
  }
  walk(dir)
  return found
}

/** 返回 { files, objects, failed }；objects 是 DO 对象数（不含各命名空间的 metadata.sqlite）。 */
export async function verifySnapshot(dir) {
  const { DatabaseSync } = await import('node:sqlite')
  const files = sqliteFiles(dir)
  const failed = []
  for (const file of files) {
    let db
    try {
      // 快照是副本，可以读写打开：SQLite 会把残留的 WAL 合并进主文件。
      db = new DatabaseSync(file)
      const rows = db.prepare('PRAGMA integrity_check').all()
      if (rows.length !== 1 || Object.values(rows[0])[0] !== 'ok') failed.push(relative(dir, file))
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } catch {
      failed.push(relative(dir, file))
    } finally {
      db?.close()
    }
  }
  const objects = files.filter(file => !file.endsWith('/metadata.sqlite')).length
  return { files: files.length, objects, failed }
}

// 用真实路径比较：/tmp 与 /private/tmp 这类软链接下也能识别为入口。
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const [command, dir] = process.argv.slice(2)
  if (command !== 'verify' || !dir) {
    console.error('usage: node backup.mjs verify <snapshot-dir>')
    process.exit(2)
  }
  const result = await verifySnapshot(dir)
  console.log(`backup verify files=${result.files} objects=${result.objects} failed=${result.failed.length}`)
  for (const file of result.failed) console.log('backup failed ' + file)
  process.exit(result.failed.length ? 1 : 0)
}
