import { configureFixture } from '../helpers/seed-lab'
import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { expect, it } from 'vitest'
import { accepted, openMatter, scenes } from '../dialogue/context-fixture'
import type { Env } from '../../../src/env'
import type { MatterDO } from '../../../src/do/matter'
import type { VisitorDO } from '../../../src/do/visitor'
import { saveScenario } from '../../../src/modules/b5/scenario'
import { uuidv7 } from '../../../src/lib/ids'

for (const scene of scenes) {
  it(scene.scenario + ' 直接存档零 A5，完全匹配才复用快照，可单独移出或保留到删事项后', async () => {
    const f = await openMatter(scene)
    const visitor = (command: object) => exports.default.fetch('https://prism.test/api/commands', {
      method: 'POST', headers: { cookie: f.cookie }, body: JSON.stringify({ requestId: uuidv7(), command }) })
    const workspace = async () => {
      const res = await exports.default.fetch('https://prism.test/api/workspace', { headers: { cookie: f.cookie } })
      return (await res.json() as any).data.state
    }
    const archive = { type: 'labArchive', name: '当时的比较' }
    expect((await f.post(archive)).status).toBe(422)
    await accepted(await configureFixture(f, { routes: [{ text: scene.route }, { text: '备选' }],
      conditions: [{ label: scene.label, values: ['成立','不成立'] }] }))
    const id = uuidv7()
    const res = await f.post(archive, id)
    expect(res.status, await res.clone().text()).toBe(200)
    const first = (await res.json() as any).data
    expect((await (await f.post(archive, id)).json() as any).data).toEqual(first)
    expect((await workspace()).experiments).toHaveLength(1)
    expect(await runInDurableObject(f.stub, (_,ctx) => ctx.storage.sql.exec("SELECT COUNT(*) n FROM gen_task WHERE call_kind='A5'").one().n)).toBe(0)
    expect((await f.snapshot()).pins).toHaveLength(1)
    await accepted(await f.post({ ...archive, name: '相同情景' }))
    expect((await f.snapshot()).pins).toHaveLength(1)
    await accepted(await visitor({ type: 'labUnarchive', id: first.archiveId }))
    expect((await f.post(archive, id)).status).toBe(404)
    const [condition] = (await f.snapshot()).conditions
    await accepted(await f.post({ type: 'labValue', id: condition.id, value: 1 }))
    const saved = await accepted(await f.post({ type: 'labSaveScenario', name: '带解释的情景' }))
    await f.wait(saved.data.taskId)
    const pins = (await f.snapshot()).pins
    await accepted(await f.post({ ...archive, name: '复用已有解释' }))
    expect((await f.snapshot()).pins).toHaveLength(2)
    const kept = (await workspace()).experiments.find((x: any) => x.name === '复用已有解释')
    expect(kept.explanation).toBe(pins.find(p => p.name === '带解释的情景')?.explanation)
    expect(kept.explanation).toBeTruthy()
    await accepted(await visitor({ type: 'deleteDraft', id: f.id }))
    const state = await workspace()
    expect(state.matters).toEqual([])
    expect(state.experiments).toContainEqual(kept)
  })
}

it.each(scenes)('$scenario 已登记的 A5 结束后只补写仍在的存档，重跑作业不会再次派发', async scene => {
  const f = await openMatter(scene)
  await accepted(await configureFixture(f, { routes: [{ text: scene.route }, { text: '备选' }],
    conditions: [{ label: scene.label, values: ['成立','不成立'] }] }))
  const bindings = env as unknown as Env
  const matter = (bindings.MATTERS as DurableObjectNamespace<MatterDO>).getByName(f.id)
  // Pause at the durable A5 task boundary so creation and removal happen before the fake reply.
  const { userId, taskId } = await runInDurableObject(matter, (_,ctx) => ctx.storage.transactionSync(() => {
    const sql = ctx.storage.sql, userId = String(sql.exec('SELECT user_id FROM matter_state').one().user_id)
    const saved = saveScenario({ sql, userId, scopeId: f.id, matterId: f.id, now: Date.now(), requestId: uuidv7(),
      command: { type: 'labSaveScenario', name: '待解释' } }, true)
    return { userId, taskId: String(saved.data.taskId) }
  }))
  const archive = async (name: string) => {
    const response = await f.post({ type: 'labArchive', name })
    expect(response.status, await response.clone().text()).toBe(200)
    return (await response.json() as { data: { archiveId: string } }).data.archiveId
  }
  const keptId = await archive('留作复盘'), removedId = await archive('临时比较')
  const owner = (bindings.VISITORS as DurableObjectNamespace<VisitorDO>).getByName(userId)
  const before = await runInDurableObject(owner, (_,ctx) => ctx.storage.sql.exec(
    "SELECT payload_json FROM cross_store_job WHERE kind='mirror_archive_explanation'").toArray())
  expect(before).toHaveLength(2)
  expect(JSON.stringify(before)).not.toContain(scene.topic)
  const remove = await exports.default.fetch('https://prism.test/api/commands', { method: 'POST', headers: { cookie: f.cookie },
    body: JSON.stringify({ requestId: uuidv7(), command: { type: 'labUnarchive', id: removedId } }) })
  expect(remove.status).toBe(200)
  await runInDurableObject(matter, instance => instance.alarm())
  await f.wait(taskId)
  const [pin] = (await f.snapshot()).pins
  expect(pin.explanation).toBeTruthy()
  for (let i = 0; i < 2; i++) {
    await runInDurableObject(owner, async (instance,ctx) => {
      ctx.storage.sql.exec("UPDATE cross_store_job SET next_attempt_at=0 WHERE kind='mirror_archive_explanation'")
      await instance.alarm()
    })
  }
  const res = await exports.default.fetch('https://prism.test/api/workspace', { headers: { cookie: f.cookie } })
  const experiments = (await res.json() as any).data.state.experiments
  expect(experiments).toHaveLength(1)
  expect(experiments[0]).toMatchObject({ id: keptId, explanation: pin.explanation })
  expect(await runInDurableObject(matter, (_,ctx) => ctx.storage.sql.exec("SELECT COUNT(*) n FROM gen_task WHERE call_kind='A5'").one().n)).toBe(1)
})

it.each(scenes)('$scenario 访客已撤权而事项副本仍在时，不再保存来源，也不补写存档', async scene => {
  const f = await openMatter(scene)
  const save = { type: 'save', judgment: { stance: scene.route, reasons: [{ id: 'r', text: scene.said }],
    conditions: [{ id: 'condition', text: scene.label }], confidence: '', next: '' } }
  const first = await f.post(save)
  expect(first.status).toBe(200)
  const { data: { versionId } } = await first.json() as { data: { versionId: string } }
  const grant = await f.post({ type: 'reference', version: versionId })
  expect(grant.status, await grant.clone().text()).toBe(200)
  const grantId = (await grant.json() as { data: { id: string } }).data.id
  await accepted(await configureFixture(f, { routes: [{ text: scene.route }, { text: '备选' }],
    conditions: [{ label: '时间安排', values: ['确定','待核实'] }] }))
  await accepted(await f.post({ type: 'useReference', id: grantId, condition: 'condition' }))
  const userId = await runInDurableObject(f.stub, (_,ctx) => {
    const sql = ctx.storage.sql, userId = String(sql.exec('SELECT user_id FROM matter_state').one().user_id)
    ctx.storage.transactionSync(() => saveScenario({ sql, userId, scopeId: f.id, matterId: f.id, now: Date.now(), requestId: uuidv7(),
      command: { type: 'labSaveScenario', name: '有来源的快照' } }, true))
    return userId
  })
  await accepted(await f.post({ type: 'labArchive', name: '保留当时的比较' }))
  const bindings = env as unknown as Env
  const owner = (bindings.VISITORS as DurableObjectNamespace<VisitorDO>).getByName(userId)
  // Inject the interval between the visitor's authoritative revocation and delivery to the matter.
  await runInDurableObject(owner, (_,ctx) => ctx.storage.sql.exec(
    "UPDATE authorization_record SET status='revoked',revoked_at=? WHERE authorization_id=?", Date.now(), grantId).toArray())
  for (const cmd of [save, { type: 'labArchive', name: '重新存档' }]) {
    const denied = await f.post(cmd)
    expect(denied.status).toBe(422)
    expect(await denied.json()).toMatchObject({ error: { details: { reason: 'reference_revoked' } } })
  }
  await runInDurableObject(owner, instance => instance.alarm())
  await runInDurableObject(owner, (_,ctx) => {
    const row = ctx.storage.sql.exec('SELECT scenario_snapshot_json FROM experiment_archive').one()
    expect(JSON.parse(String(row.scenario_snapshot_json)).explanation).toBeUndefined()
    expect(ctx.storage.sql.exec("SELECT status FROM cross_store_job WHERE kind='mirror_archive_explanation'").one().status).toBe('done')
    expect(ctx.storage.sql.exec('SELECT count(*) AS n FROM judgment_version').one().n).toBe(1)
  })
})
