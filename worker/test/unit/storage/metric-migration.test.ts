import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { URL } from 'node:url'
import { expect, test } from 'vitest'
import { migrateUniqueMetricRun } from '../../../../scripts/sql/0002_unique_metric_run.mjs'

const schema = readFileSync(new URL('../../../../scripts/sql/schema.sql', import.meta.url), 'utf8')
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`

test('主线基线全局库复用运行时 v2，保留已知值、报告冲突并清理不合约的文本', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(schema)
    const insert = db.prepare(`INSERT INTO turn_metric
      (metric_id,run_id,matter_id,call_kind,created_at,input_tokens,output_tokens,total_ms,cost_micro_cny,model_name,prompt_version,material_ids_json,error_code)
      VALUES (?, ?, ?, 'A1', 0, ?, ?, ?, ?, ?, ?, ?, ?)`)
    insert.run(id(1), id(10), id(20), 0, null, null, null, 'free text', 'free text', '["free text"]', 'free text')
    insert.run(id(2), id(10), null, 22, 10, 90, 280, null, null, null, null)
    insert.run('free-text-id', 'free-text-run', null, 15, null, null, null, null, null, null, null)
    const migrate = () => migrateUniqueMetricRun((sql, ...values) =>
      db.prepare(sql).all(...values) as Record<string, string | number | null>[], 123)
    db.exec('BEGIN')
    expect(migrate()).toBe(1)
    db.exec('COMMIT')
    expect(migrate()).toBe(0)
    expect(db.prepare(`SELECT metric_id,run_id,matter_id,input_tokens,output_tokens,total_ms,cost_micro_cny,
      model_name,prompt_version,material_ids_json,error_code FROM turn_metric WHERE run_id = ?`).get(id(10))).toEqual({
      metric_id: id(1), run_id: id(10), matter_id: id(20), input_tokens: 0, output_tokens: 10, total_ms: 90,
      cost_micro_cny: 280, model_name: null, prompt_version: null, material_ids_json: null, error_code: 'INTERNAL_ERROR',
    })
    expect(db.prepare('SELECT metric_id,input_tokens FROM turn_metric WHERE run_id IS NULL').get())
      .toEqual({ metric_id: id(3), input_tokens: 15 })
    expect(db.prepare('SELECT version, name FROM schema_migration ORDER BY version').all()).toEqual([
      { version: 1, name: '0001_init' }, { version: 2, name: '0002_unique_metric_run' },
    ])
    expect(() => insert.run(id(4), id(10), null, null, null, null, null, null, null, null, null)).toThrow(/UNIQUE/)
    insert.run(id(5), null, null, null, null, null, null, null, null, null, null)
  } finally {
    db.close()
  }
})
