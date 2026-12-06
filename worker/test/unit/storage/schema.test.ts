import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { URL } from 'node:url'
import { afterEach, beforeEach, expect, test } from 'vitest'

let db: DatabaseSync
beforeEach(() => {
  db = new DatabaseSync(':memory:')
  db.exec(readFileSync(new URL('../../../../scripts/sql/schema.sql', import.meta.url), 'utf8'))
  expect(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys).toBe(1)
  db.exec(`INSERT INTO matter_state (matter_id,user_id,topic,original_topic,scenario,created_at,updated_at)
    VALUES ('m','u','topic','topic','career',0,0)`)
})
afterEach(() => db.close())

test('A4 requires a drop verdict when a reviewed node is dropped', () => {
  const drop = db.prepare(`INSERT INTO strata_node
    (node_id,matter_id,depth,origin,text,status,visibility,review_verdict,drop_reason,created_at,updated_at)
    VALUES ('node','m','surface','ai','text','candidate','dropped',?,'duplicate',0,0)`)
  expect(() => drop.run(null)).toThrow(/CHECK/)
  expect(() => drop.run('keep')).toThrow(/CHECK/)
  drop.run('drop')
})

test('revoking a reference clears its copied scope in the same write', () => {
  db.exec(`INSERT INTO history_reference VALUES ('ref','m','j','v','auth','V1','{}','active',0,NULL)`)
  expect(() => db.exec("UPDATE history_reference SET scope_json=NULL")).toThrow(/CHECK/)
  expect(() => db.exec("UPDATE history_reference SET status='revoked', revoked_at=1")).toThrow(/CHECK/)
  db.exec("UPDATE history_reference SET status='revoked', revoked_at=1, scope_json=NULL")
  expect(db.prepare('SELECT status, scope_json FROM history_reference').get()).toEqual({
    status: 'revoked', scope_json: null,
  })
})

test('correction history allows a lost option in each ordinal and preserves originally unset values', () => {
  db.exec(`INSERT INTO lab_condition (condition_id,matter_id,label,value_a,value_b,origin,sort_order,created_at,updated_at)
    VALUES ('c','m','时段','上午','下午','direct',0,0,0)`)
  const insert = db.prepare(`INSERT INTO fact_correction
    (correction_id,matter_id,condition_id,previous_verified,previous_current,new_value,via,created_at)
    VALUES ('edit','m','c',?,?,?,'direct',0)`)
  insert.run(null, null, 1)
  const fields = ['previous_verified','previous_current','new_value'] as const
  for (const field of fields) {
    const update = db.prepare(`UPDATE fact_correction SET ${field} = ? WHERE correction_id = 'edit'`)
    for (const index of [0,1,-1]) {
      update.run(index)
      expect(db.prepare(`SELECT ${field} FROM fact_correction`).get()?.[field]).toBe(index)
    }
    for (const invalid of [-2,2]) expect(() => update.run(invalid)).toThrow(/CHECK/)
  }
  expect(() => db.exec('UPDATE fact_correction SET new_value = NULL')).toThrow(/NOT NULL/)
  expect(db.prepare('SELECT undone_at FROM fact_correction').get()?.undone_at).toBeNull()
})
