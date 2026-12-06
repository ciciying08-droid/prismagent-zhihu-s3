// 用法：先执行 schema.sql，再用 node scripts/sql/migrate-global.mjs DATABASE 升级全局库。
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { migrateUniqueMetricRun } from './0002_unique_metric_run.mts'
import { migrateMetricIssueCodes } from './0003_metric_issue_codes.mts'

export function migrateGlobal(db, appliedAt = Date.now()) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const sql = (statement, ...bindings) => db.prepare(statement).all(...bindings)
    const conflicts = migrateUniqueMetricRun(sql, appliedAt)
    migrateMetricIssueCodes(sql, appliedAt)
    db.exec('COMMIT')
    return { conflicts }
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3) throw new Error('usage: node scripts/sql/migrate-global.mjs DATABASE')
  const db = new DatabaseSync(process.argv[2])
  try {
    console.log(JSON.stringify(migrateGlobal(db)))
  } finally {
    db.close()
  }
}
