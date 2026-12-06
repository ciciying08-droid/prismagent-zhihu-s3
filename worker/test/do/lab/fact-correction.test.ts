import { pinStatus } from '@prism/shared/domain/rules'
import { scenarioGuides } from '@prism/shared/domain/scenarios'
import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { expect, it } from 'vitest'
import type { Env } from '../../../src/env'
import { uuidv7 } from '../../../src/lib/ids'
import { matterEvents } from '../helpers/matter-events'

it.each([
  { scenario: 'career' as const, topic: '比较团队带教条件', inLab: true },
  { scenario: 'research' as const, topic: '核实研究样本来源', inLab: false },
])('AT08 $scenario 更正锁定事实，按当前修订撤销，保留另一项事实', async ({ scenario, topic, inLab }) => {
  const api = 'https://prism.test/api'
  const session = await exports.default.fetch(api + '/session', { method: 'POST', body: '{}' })
  const cookie = session.headers.get('set-cookie')!.split(';')[0]
  const post = (path: string, command: object, revision?: number, requestId = uuidv7()) =>
    exports.default.fetch(api + path, { method: 'POST', headers: { cookie }, body: JSON.stringify({ command, requestId, expectedRevision: revision }) })
  const start = await post('/commands', { type: 'start', topic: scenarioGuides[scenario].prompt, scenario })
  const { data: { created: matterId } } = await start.json() as { data: { created: string } }
  const path = '/matters/' + matterId + '/commands'
  const matter = (env as unknown as Env).MATTERS.getByName(matterId)
  const custom = uuidv7(), pinId = uuidv7()
  const metricKey = inLab ? 'mentor' : 'collect'
  const previousValue = inLab ? 1 : null
  const condition = uuidv7(), other = uuidv7(), node = uuidv7()
  await runInDurableObject(matter, (_, ctx) => {
    const sql = ctx.storage.sql, now = Date.now()
    for (const [id, label, verified] of [[condition,topic,null], [other,'其他前提',1]] as const) {
      sql.exec(`INSERT INTO lab_condition(condition_id,matter_id,label,value_a,value_b,origin,in_lab,current_value,
        verified_value,sort_order,created_at,updated_at) VALUES(?,?,?,'成立','不成立','user',?,?,?,0,?,?)`,
        id,matterId,label,inLab ? 1 : 0,previousValue,verified,now,now)
    }
    sql.exec(`INSERT INTO lab_variable(variable_id,matter_id,origin,metric_key,label,kind,spec_json,current_value_json,
      baseline_value_json,sort_order,created_at,updated_at) VALUES(?,?,'metric',?,'周数','number','{"min":0,"max":8}','4','0',0,?,?)`,
      uuidv7(),matterId,metricKey,now,now)
    sql.exec(`INSERT INTO lab_variable(variable_id,matter_id,origin,label,kind,hint,spec_json,current_value_json,
      baseline_value_json,sort_order,created_at,updated_at) VALUES(?,?,'custom','时段','select','可用时段',?,'0','1',1,?,?)`,
      custom,matterId,JSON.stringify({ options: ['上午','下午'] }),now,now)
    const frozen = { conditions: [condition, other].map(id => ({ id, label: id === condition ? topic : '其他前提',
      values: ['成立','不成立'], verified: id === condition ? null : 1 })), values: { [condition]: previousValue, [other]: 1 }, results: [] }
    sql.exec(`INSERT INTO scenario_snapshot(snapshot_id,matter_id,kind,name,snapshot_schema_version,snapshot_json,
      created_at,updated_at) VALUES(?,?,'saved','原先的情景',1,?,?,?)`,pinId,matterId,JSON.stringify(frozen),now,now)
    sql.exec(`INSERT INTO strata_node(node_id,matter_id,depth,kind,origin,text,status,condition_id,created_at,updated_at)
      VALUES(?,?,'middle','cause','ai',?,'candidate',?,?,?)`,node,matterId,topic,condition,now,now)
  })
  const command = { type: 'correct', condition, value: 0 }
  const requestId = uuidv7(), response = await post(path, command, 1, requestId)
  expect(response.status).toBe(200)
  const receipt = (await response.json() as { data: { seq: number } }).data
  expect((await (await post(path, command, 1, requestId)).json() as { data: object }).data).toEqual(receipt)
  let change = ''
  for await (const frame of matterEvents(cookie, matterId, receipt.seq - 1)) {
    expect(frame).toMatchObject({ type: 'patch', seq: receipt.seq, set: {
      facts: { [condition]: { verified: 0, revision: 2 }, [other]: { verified: 1 } },
      clues: [{ id: node, status: '已改', conditionRevision: 2 }], corrections: [{ previous: null, previousValue, value: 0, undone: false }],
    } })
    if (frame.type === 'patch') {
      expect(frame.set.metrics).toEqual({ [metricKey]: 4 })
      expect(frame.set.labV2?.custom).toEqual([{ id: custom, custom: true, kind: 'select', label: '时段', hint: '可用时段',
        initial: 1, options: ['上午', '下午'] }])
      expect(frame.set.labV2?.values[custom]).toBe(0)
      expect(frame.set.labV2?.baseline[custom]).toBe(1)
      change = frame.set.corrections![0].id
      expect(frame.set.conditions!.some(c => c.id === condition)).toBe(inLab)
    }
    break
  }
  for await (const frame of matterEvents(cookie, matterId)) {
    if (frame.type === 'snapshot') {
      expect(frame.matter.pins[0].values[condition]).toBe(previousValue)
      expect(pinStatus(frame.matter, frame.matter.pins[0])).toBe('基于旧条件')
    }
    break
  }
  expect((await post(path, command, 1)).status).toBe(409)
  const same = await post(path, command, 2)
  expect(await same.json()).toMatchObject({ error: { details: { reason: 'same_value' } } })
  const second = await post(path, { ...command, value: 1 }, 2)
  expect(second.status).toBe(200)
  const undo = { type: 'undo', id: change }
  expect((await post(path, undo, 2)).status).toBe(409)
  expect(await (await post(path, undo, 3)).json()).toMatchObject({ error: { details: { reason: 'undo_not_latest' } } })
  const secondId = await runInDurableObject(matter, (_, ctx) => ctx.storage.sql.exec(
    'SELECT correction_id FROM fact_correction WHERE correction_id<>?', change).one().correction_id)
  expect((await post(path, { type: 'undo', id: secondId }, 3)).status).toBe(200)
  const restored = await post(path, undo, 4)
  expect(restored.status).toBe(200)
  const endSeq = (await restored.json() as { data: { seq: number } }).data.seq
  if (!inLab) for await (const frame of matterEvents(cookie, matterId, endSeq - 1)) {
    expect(frame).toMatchObject({ type: 'patch', set: { values: {}, labV2: { values: { [custom]: 0 } } } })
    break
  }
  for await (const frame of matterEvents(cookie, matterId)) {
    expect(frame).toMatchObject({ type: 'snapshot', matter: { facts: { [other]: { verified: 1 } },
      clues: [{ id: node, status: '候选', conditionRevision: 5 }] } })
    if (frame.type === 'snapshot') {
      expect(frame.matter.facts[condition]).toBeUndefined()
      expect(frame.matter.pins[0].values[condition]).toBe(previousValue)
      expect(pinStatus(frame.matter, frame.matter.pins[0])).toBe('')
    }
    break
  }
  await runInDurableObject(matter, (_, ctx) => {
    const sql = ctx.storage.sql
    expect(sql.exec('SELECT verified_value,current_value FROM lab_condition WHERE condition_id=?', condition).one())
      .toEqual({ verified_value: null, current_value: previousValue })
    expect(sql.exec('SELECT COUNT(*) AS n FROM gen_task').one().n).toBe(1)
  })
  // configure remaps historical positions to -1 when option text disappears.
  const third = await post(path, command, 5)
  expect(third.status).toBe(200)
  const invalid = await runInDurableObject(matter, (_, ctx) => {
    const sql = ctx.storage.sql
    sql.exec('UPDATE fact_correction SET previous_current=-1 WHERE undone_at IS NULL')
    return sql.exec('SELECT correction_id FROM fact_correction WHERE undone_at IS NULL').one().correction_id
  })
  const unavailable = { type: 'undo', id: invalid }
  expect((await post(path, unavailable, 5)).status).toBe(409)
  const blocked = await post(path, unavailable, 6)
  expect(blocked.status).toBe(422)
  expect(await blocked.json()).toMatchObject({ error: { details: { reason: 'undo_unavailable' } } })
  await runInDurableObject(matter, (_, ctx) => {
    expect(ctx.storage.sql.exec('SELECT revision FROM lab_condition WHERE condition_id=?', condition).one().revision).toBe(6)
    expect(ctx.storage.sql.exec('SELECT undone_at FROM fact_correction WHERE correction_id=?', invalid).one().undone_at).toBe(null)
  })
})
