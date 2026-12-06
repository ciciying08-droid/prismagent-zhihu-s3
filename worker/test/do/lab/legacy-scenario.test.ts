import { configureFixture } from '../helpers/seed-lab'
import { runInDurableObject } from 'cloudflare:test'
import { expect, it } from 'vitest'
import type { Pin } from '@prism/shared/domain/types'
import { accepted, openMatter, scenes } from '../dialogue/context-fixture'
import { uuidv7 } from '../../../src/lib/ids'

it.each(scenes)('AT08 $scenario 旧快照只沿用冻结的路线和理由', async scene => {
  const f = await openMatter(scene)
  await accepted(await configureFixture(f, { routes: [{ text: scene.route }, { text: '对照方案' }],
    conditions: [{ label: scene.label, values: ['已确认', '待核实'] }] }))
  const { routes, conditions } = await f.snapshot()
  const c = conditions[0], route = routes[0], old = uuidv7(), reason = uuidv7(), ref = uuidv7()
  const laterText = '保存之后才引入的历史理由'
  const pin: Partial<Pin> = { conditions, values: { [c.id]: 0 }, results: routes.map(route => ({ route, lines: [] })) }
  if (scene.scenario === 'research') pin.plans = [{ route, conditions: [], verify: [],
    reasons: [{ id: reason, text: '原情景的理由', source: 'user', state: 'yes', basis: '假设' }] }]
  await runInDurableObject(f.stub, (_, ctx) => {
    const sql = ctx.storage.sql, now = Date.now()
    sql.exec(`INSERT INTO scenario_snapshot(snapshot_id,matter_id,kind,name,snapshot_schema_version,snapshot_json,
      created_at,updated_at) VALUES(?,?,'saved','历史情景',1,?,?,?)`, old, f.id, JSON.stringify(pin), now, now)
    sql.exec(`INSERT INTO history_reference(reference_id,matter_id,judgment_id,version_id,authorization_id,label,scope_json,
      status,referenced_at) VALUES(?,?,?,?,?,'其他记录',?,'active',?)`, ref, f.id, uuidv7(), uuidv7(), uuidv7(),
      JSON.stringify({ reasons: [{ id: 'r', text: laterText }], conditions: [] }), now)
    sql.exec(`INSERT INTO lab_reason(reason_id,matter_id,route_id,text,origin,reference_id,sort_order,created_at,updated_at)
      VALUES(?,?,?,?,'reference',?,0,?,?)`, uuidv7(), f.id, route.id, laterText, ref, now, now)
    if (pin.plans) sql.exec(`INSERT INTO lab_reason(reason_id,matter_id,route_id,text,origin,sort_order,created_at,updated_at)
      VALUES(?,?,?,'后来改写的理由','user',1,?,?)`, reason, f.id, route.id, now, now)
  })
  await accepted(await f.post({ type: 'correct', condition: c.id, value: 1 }, undefined, c.revision))
  const receipt = await accepted(await f.post({ type: 'labSaveScenario', base: old, name: '重算' }))
  await f.wait(receipt.data.taskId)
  const saved = (await f.snapshot()).pins.find(p => p.base === old)!
  expect(saved.values[c.id]).toBe(1)
  expect(saved.refs).toEqual([])
  expect(saved.reasonRules).toEqual(scene.scenario === 'career' ? [] : [
    { id: reason, route: route.id, text: '原情景的理由', source: 'user', links: [] },
  ])
  expect(JSON.stringify(saved)).not.toContain(laterText)
})

it('旧格式保留的来源仍须查访客授权，缺少关联行不能绕过重算检查', async () => {
  const f = await openMatter(scenes[0])
  await accepted(await configureFixture(f, { routes: [{ text: '方案甲' }, { text: '方案乙' }],
    conditions: [{ label: '带教安排', values: ['有', '无'] }] }))
  const { routes, conditions: [condition] } = await f.snapshot()
  const base = uuidv7(), ref = uuidv7()
  await runInDurableObject(f.stub, (_, ctx) => {
    const sql = ctx.storage.sql, now = Date.now()
    sql.exec(`INSERT INTO history_reference(reference_id,matter_id,judgment_id,version_id,authorization_id,label,scope_json,
      status,referenced_at) VALUES(?,?,?,?,?,'旧的来源',?,'active',?)`, ref, f.id, uuidv7(), uuidv7(), uuidv7(),
      JSON.stringify({ reasons: [], conditions: [{ id: 'c', text: condition.label }] }), now)
    const frozen = { conditions: [{ ...condition, ref }], results: routes.map(route => ({ route, lines: [] })), values: { [condition.id]: 0 } }
    sql.exec(`INSERT INTO scenario_snapshot(snapshot_id,matter_id,kind,name,snapshot_schema_version,snapshot_json,
      created_at,updated_at) VALUES(?,?,'saved','原快照',1,?,?,?)`, base, f.id, JSON.stringify(frozen), now, now)
  })
  await accepted(await f.post({ type: 'correct', condition: condition.id, value: 1 }, undefined, condition.revision))
  const refused = await f.post({ type: 'labSaveScenario', name: '重算', base })
  expect(refused.status).toBe(422)
  expect(await refused.json()).toMatchObject({ error: { details: { reason: 'reference_revoked' } } })
  expect((await f.snapshot()).pins).toHaveLength(1)
})
