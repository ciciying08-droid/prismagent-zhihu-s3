import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { expect, it } from 'vitest'
import type { Env } from '../../../src/env'
import { uuidv7 } from '../../../src/lib/ids'
import { enqueueJob } from '../../../src/modules/b1/lifecycle/jobs'
import { flushBoardRevocations } from '../../../src/modules/b3/board-reference'
import { accepted, openMatter, scenes } from '../dialogue/context-fixture'
import { clientFrame, matterEvents } from '../helpers/matter-events'

type MatterFixture = Awaited<ReturnType<typeof openMatter>>

async function seedNodes(matter: MatterFixture, label: string) {
  const blind = uuidv7(), hidden = uuidv7(), variable = uuidv7(), route = uuidv7(), condition = uuidv7()
  await runInDurableObject(matter.stub, (_, ctx) => {
    const sql = ctx.storage.sql, now = Date.now()
    sql.exec(`INSERT INTO lab_condition(condition_id,matter_id,label,value_a,value_b,origin,sort_order,created_at,updated_at)
      VALUES(?, ?, ?, '明确','不明','ai',0,?,?)`, condition, matter.id, label, now, now)
    sql.exec(`INSERT INTO matter_route(route_id,matter_id,label,status,origin,sort_order,created_at,updated_at)
      VALUES(?,?,'备选方向','accepted','user',0,?,?)`,route,matter.id,now,now)
    for (const [id, kind, layer, text, visibility, dependency] of [
      [blind, 'blind', 'blindspot', label + '可能改变', 'visible', null],
      [hidden, 'blind', 'blindspot', label + '尚待审查', 'pending_review', null],
      [variable, 'cause', 'variable', label, 'visible', condition],
      [route, 'route', 'claim', '备选方向', 'visible', null],
    ] as const) {
      sql.exec(`INSERT INTO strata_node(node_id,matter_id,kind,layer,depth,origin,text,status,visibility,condition_id,created_at,updated_at)
        VALUES(?,?,?,?,'deep','ai',?,'candidate',?,?,?,?)`, id, matter.id, kind, layer, text, visibility, dependency, now, now)
    }
    sql.exec('UPDATE strata_node SET route_id=? WHERE node_id=?',route,route)
  })
  return { blind, hidden, variable, route, condition }
}

it('待补充节点投影保留槽位，拒绝认领和移除', async () => {
  const m = await openMatter(scenes[0]), id = uuidv7()
  await runInDurableObject(m.stub, (_, ctx) => {
    const now = Date.now()
    ctx.storage.sql.exec(`INSERT INTO strata_node(node_id,matter_id,kind,layer,depth,origin,text,status,visibility,missing_slot,created_at,updated_at)
      VALUES(?,?,'cause','evidence','surface','pending','待补充 · 参考的经验','candidate','visible','experience',?,?)`,
      id, m.id, now, now)
  })
  for (const op of ['accept', 'pick', 'remove']) {
    expect((await m.post({ type: 'clue', id, op })).status).toBe(404)
  }
  expect((await m.snapshot()).clues.find(n => n.id === id)).toMatchObject({
    layer: 'evidence', missingSlot: 'experience', status: '候选', picked: false,
  })
})

it.each(scenes)('AT07 $scenario 五层访问、盲点认可补充驳回及重放', async scene => {
  const m = await openMatter(scene), { blind, hidden } = await seedNodes(m, scene.label)
  const key = '3:' + blind
  const annotate = (fields: object, requestId?: string) => m.post({ type: 'geoAnnotate', key, ...fields }, requestId)
  for (const command of [
    { type: 'clue', op: 'accept', id: hidden }, { type: 'geoAnnotate', key: '3:' + hidden, notes: ['隐藏'] },
    { type: 'geoAnnotate', key: '3:' + uuidv7(), notes: ['不存在'] },
  ]) expect((await m.post(command)).status).toBe(404)
  expect((await m.post({ type: 'geoAnnotate', key: 'outside', notes: [] })).status).toBe(400)
  expect((await annotate({ notes: ['字'.repeat(501)] })).status).toBe(400)
  expect((await annotate({ notes: Array(21).fill('备注') })).status).toBe(400)
  expect((await m.post({ type: 'geoVisit', index: 5 })).status).toBe(400)
  await accepted(await m.post({ type: 'geoVisit', index: 1 }))
  expect((await m.snapshot()).geoV2).toMatchObject({ started: false, explored: [1] })
  await accepted(await m.post({ type: 'geoBegin', index: 3 }))
  await accepted(await m.post({ type: 'geoVisit', index: 3, excavated: true }))
  expect((await m.snapshot()).geoV2).toMatchObject({ started: true, explored: [1, 3], active: 4 })
  await accepted(await m.post({ type: 'geoVisit', index: 4, excavated: true }))
  expect((await m.snapshot()).geoV2?.active).toBe(0)
  await accepted(await m.post({ type: 'geoVisit', index: 0, excavated: true }))
  await accepted(await m.post({ type: 'geoVisit', index: 2, excavated: true }))
  expect((await m.snapshot()).geoV2?.explored).toEqual([1, 3, 4, 0, 2])

  const clue = (op: string, requestId?: string) => m.post({ type: 'clue', id: blind, op }, requestId)
  const pickId = uuidv7()
  const pick = await accepted(await clue('pick', pickId))
  expect((await accepted(await clue('pick', pickId))).data).toEqual(pick.data)
  const item = async () => (await m.snapshot()).clues.find(n => n.id === blind)
  expect(await item()).toMatchObject({ picked: true, explicit: false, status: '已认可' })
  await accepted(await clue('pick'))
  expect(await item()).toMatchObject({ picked: false, status: '候选' })
  await accepted(await clue('accept'))
  await accepted(await clue('pick'))
  await accepted(await clue('pick'))
  expect(await item()).toMatchObject({ picked: false, explicit: true, status: '已认可' })

  const note = scene.label + '需向负责人复核'
  await accepted(await annotate({ status: '已认可', impact: 3, control: 1, notes: ['旧补充'] }))
  const id = uuidv7(), cursor = (await m.snapshot()).seq
  const write = await accepted(await annotate({ notes: [note] }, id))
  const replacement = { status: '已认可', impact: 3, control: 1, notes: [note] }
  for await (const frame of matterEvents(m.cookie, m.id, cursor)) {
    expect(frame).toMatchObject({ type: 'patch', seq: write.data.seq, set: { geoV2: { annotations: { [key]: replacement } } } })
    break
  }
  expect((await accepted(await annotate({ notes: [note] }, id))).data).toEqual(write.data)
  expect((await annotate({ notes: [] }, id)).status).toBe(409)
  expect((await m.snapshot()).geoV2?.annotations[key]).toMatchObject(replacement)
  await accepted(await clue('remove'))
  expect(await item()).toMatchObject({ picked: false, status: '不相关' })
}, 15_000)

it.each(scenes)('AT07 $scenario 只允许本事项的可见材料卡和地层接受标注', async scene => {
  const m = await openMatter(scene), { blind, hidden } = await seedNodes(m, scene.label)
  const evidence = uuidv7(), hiddenEvidence = uuidv7(), source = uuidv7()
  await runInDurableObject(m.stub, (_, ctx) => {
    const sql = ctx.storage.sql, now = Date.now()
    sql.exec(`INSERT INTO material_source(source_id,matter_id,platform,fetch_status,created_at,updated_at)
      VALUES(?,?,'user','not_fetched',?,?)`, source, m.id, now, now)
    for (const [id, node] of [[evidence, blind], [hiddenEvidence, hidden]]) {
      sql.exec(`INSERT INTO evidence(evidence_id,matter_id,source_id,card_status,user_text,created_at,updated_at)
        VALUES(?,?,?,'user_reported',?,?,?)`, id, m.id, source, scene.said, now, now)
      sql.exec('INSERT INTO node_material VALUES(?,?)', node, id)
    }
  })
  const mark = (key: string) => ({ type: 'geoAnnotate', key, status: '待验证' })
  await accepted(await m.post(mark('1:' + evidence)))
  await accepted(await m.post(mark('4:layer')))
  expect((await m.snapshot()).geoV2?.annotations).toMatchObject({
    ['1:' + evidence]: { status: '待验证' }, '4:layer': { status: '待验证' },
  })
  expect((await m.post(mark('1:' + hiddenEvidence))).status).toBe(404)
  const other = await openMatter(scene, m.cookie)
  expect((await other.post(mark('1:' + evidence))).status).toBe(404)
  expect((await other.post({ type: 'clue', op: 'pick', id: blind })).status).toBe(404)
}, 15_000)

it.each(scenes)('AT07 $scenario 公开修订冲突、同步路与条件、移除路触发就绪重算', async scene => {
  const m = await openMatter(scene), ids = await seedNodes(m, scene.label)
  const other = (await (await m.post({type:'route',op:'add',label:'另一方向'},undefined,0)).json() as {data:{id:string}}).data.id
  await accepted(await m.post({type:'configure',routeIds:[ids.route,other],conditionIds:[ids.condition]},undefined,(await m.snapshot()).seq))
  const edit = (id: string, text: string, revision: number, requestId?: string) => m.post({ type: 'clue', op: 'edit', id, text }, requestId, revision)
  const name = '进一步核实' + scene.label, firstId = uuidv7()
  const before = await m.snapshot()
  const edited = await accepted(await edit(ids.variable, name, 1, firstId))
  for await (const frame of matterEvents(m.cookie, m.id, before.seq)) {
    expect(frame).toMatchObject({ type: 'patch', seq: edited.data.seq, set: {
      conditions: expect.arrayContaining([expect.objectContaining({ id: ids.condition, label: name, revision: 2 })]),
      clues: expect.arrayContaining([expect.objectContaining({ id: ids.variable, conditionRevision: 2, text: name })]),
    } })
    break
  }
  expect((await accepted(await edit(ids.variable, name, 1, firstId))).data).toEqual(edited.data)
  const stale = await edit(ids.variable, '另一标签的改写', 1)
  expect(stale.status).toBe(409)
  expect(await stale.json()).toMatchObject({ error: { code: 'REVISION_CONFLICT', details: { currentRevision: 2 } } })
  const snapshot = await m.snapshot()
  expect(snapshot.clues.find(n => n.id === ids.variable)).toMatchObject({
    revision: 2, originalText: scene.label, text: name, status: '已改', conditionRevision: 2, conditionLabel: name,
  })
  expect(snapshot.conditions.find(c => c.id === ids.condition)).toMatchObject({ label: name, revision: 2 })
  expect((await edit(ids.variable, '字'.repeat(201), 2)).status).toBe(400)
  await accepted(await edit(ids.variable, '第二次改写', 2))
  expect((await m.snapshot()).clues.find(n => n.id === ids.variable)?.originalText).toBe(scene.label)
  await accepted(await edit(ids.route, '优先' + scene.route, 1))
  expect((await m.snapshot()).routes).toContainEqual({ id: ids.route, text: '优先' + scene.route })
  const cursor = (await m.snapshot()).seq
  const receipt = await accepted(await m.post({ type: 'clue', id: ids.route, op: 'remove' }))
  expect(await clientFrame(m,cursor)).toMatchObject({ type: 'patch', seq: receipt.data.seq, set: { labReady: false } })
  const removed = await m.snapshot()
  expect(removed.routes).toHaveLength(1)
  expect(removed.labReady).toBe(false)
}, 15_000)

it.each(scenes)('AT07 $scenario 普通驳回保留共用条件与核实历史，清理无主候选', async scene => {
  const m = await openMatter(scene), ids = await seedNodes(m, scene.label)
  const peer = uuidv7()
  await runInDurableObject(m.stub, (_, ctx) => {
    const now = Date.now()
    ctx.storage.sql.exec(`INSERT INTO strata_node(node_id,matter_id,layer,kind,depth,origin,text,status,condition_id,created_at,updated_at)
      VALUES(?,?,'variable','cause','middle','ai','另一条独立的依据','candidate',?,?,?)`, peer, m.id, ids.condition, now, now)
  })
  await accepted(await m.post({ type: 'clue', id: ids.variable, op: 'remove' }))
  expect((await m.snapshot()).clues.find(n => n.id === peer)).toMatchObject({ condition: ids.condition })
  const cursor = (await m.snapshot()).seq
  const gone = await accepted(await m.post({ type: 'clue', id: peer, op: 'remove' }))
  const cleanFrame = await clientFrame(m,cursor)
  expect(cleanFrame).toMatchObject({ type: 'snapshot', seq: gone.data.seq })
  expect(cleanFrame.matter).not.toHaveProperty('labV2')
  await runInDurableObject(m.stub, (_, ctx) => {
    expect(ctx.storage.sql.exec('SELECT condition_id FROM lab_condition WHERE condition_id=?', ids.condition).toArray()).toEqual([])
  })

  const next = await seedNodes(m, '另一个' + scene.label)
  const other = (await (await m.post({type:'route',op:'add',label:'另一方向'},undefined,0)).json() as {data:{id:string}}).data.id
  await accepted(await m.post({type:'configure',routeIds:[next.route,other],conditionIds:[next.condition]},undefined,(await m.snapshot()).seq))
  const condition = (await m.snapshot()).conditions[0]
  await accepted(await m.post({ type: 'correct', condition: condition.id, value: 1 }, uuidv7(), condition.revision))
  await accepted(await m.post({ type: 'clue', id: next.variable, op: 'remove' }))
  const clean = await m.snapshot()
  expect(clean.labReady).toBe(true)
  expect(clean.conditions).toEqual([])
  expect(clean.facts[condition.id]).toMatchObject({ verified: 1 })
  const correction = clean.corrections.find(record => record.condition === condition.id)!
  expect(correction.undone).toBe(false)
  await accepted(await m.post({ type: 'undo', id: correction.id }, uuidv7(), clean.facts[condition.id].revision))
  expect((await m.snapshot()).clues.find(n => n.id === next.variable)?.status).toBe('不相关')
}, 15_000)

it.each(scenes)('AT07 $scenario 驳回引用节点清理授权、当前关联及旧游标，重发返回原结果', async scene => {
  const m = await openMatter(scene)
  const ref = uuidv7(), grant = uuidv7(), node = uuidv7(), local = uuidv7(), condition = uuidv7()
  const reason = uuidv7(), route = uuidv7(), linkedRoute = uuidv7(), privateText = scene.label + '历史引用片段'
  const otherGrant = uuidv7()
  const user = await runInDurableObject(m.stub, (_, ctx) => {
    const sql = ctx.storage.sql, now = Date.now()
    sql.exec(`INSERT INTO history_reference(reference_id,matter_id,judgment_id,version_id,authorization_id,label,scope_json,status,referenced_at)
      VALUES(?,?,'judgment','version',?,'历史判断',?,'active',?)`, ref, m.id, grant, JSON.stringify({ reasons: [{ id: 'old', text: privateText }] }), now)
    sql.exec(`INSERT INTO strata_node(node_id,matter_id,layer,kind,depth,origin,text,status,reference_id,created_at,updated_at)
      VALUES(?,?,'claim','route','surface','reference',?,'accepted',?,?,?)`, node, m.id, privateText, ref, now, now)
    for (const [id,label,origin,order] of [[route,'保留的路','user',0],[linkedRoute,privateText,'reference',1]] as const) {
      sql.exec(`INSERT INTO matter_route(route_id,matter_id,label,status,origin,sort_order,created_at,updated_at)
        VALUES(?,?,?,'accepted',?,?,?,?)`,id,m.id,label,origin,order,now,now)
      sql.exec('INSERT INTO lab_route(route_id,matter_id,sort_order,created_at,updated_at) VALUES(?,?,?,?,?)',id,m.id,order,now,now)
    }
    sql.exec('UPDATE strata_node SET route_id=? WHERE node_id=?',linkedRoute,node)
    for (const [id, origin, refId] of [[condition, 'reference', ref], [local, 'user', null]] as const) {
      sql.exec(`INSERT INTO lab_condition(condition_id,matter_id,label,value_a,value_b,origin,reference_id,in_lab,sort_order,created_at,updated_at)
        VALUES(?,?,?,'是','否',?,?,1,0,?,?)`, id, m.id, refId ? privateText : '本人的条件', origin, refId, now, now)
    }
    sql.exec(`INSERT INTO lab_reason(reason_id,matter_id,route_id,text,origin,sort_order,created_at,updated_at)
      VALUES(?,?,?,'本人的理由','user',0,?,?)`, reason, m.id, route, now, now)
    for (const id of [condition, local]) sql.exec('INSERT INTO reason_condition VALUES(?,?,0)', reason, id)
    sql.exec('UPDATE matter_state SET lab_ready=1 WHERE matter_id=?',m.id)
    return String(sql.exec('SELECT user_id FROM matter_state WHERE matter_id=?', m.id).one().user_id)
  })
  const visitor = (env as unknown as Env).VISITORS.getByName(user)
  await runInDurableObject(visitor, (_, ctx) => {
    const now = Date.now()
    for (const id of [grant, otherGrant]) ctx.storage.sql.exec(`INSERT INTO authorization_record(authorization_id,user_id,purpose,judgment_id,version_id,matter_id,scope_json,status,authorized_at,created_at)
      VALUES(?,?,'exploration_context','judgment','version',?,'{}','authorized',?,?)`, id, user, m.id, now, now)
  })
  const annotate = { type: 'geoAnnotate', key: '0:' + node, notes: [privateText] }, noteId = uuidv7()
  const old = await accepted(await m.post(annotate, noteId))
  const cmd = { type: 'clue', op: 'remove', id: node }, requestId = uuidv7()
  const result = await accepted(await m.post(cmd, requestId))
  expect((await accepted(await m.post(cmd, requestId))).data).toEqual(result.data)
  const clean = await m.snapshot(old.data.seq)
  expect(JSON.stringify(clean)).not.toContain(privateText)
  expect(clean.references).toEqual([])
  expect(clean.reasons.find(r => r.id === reason)).toMatchObject({ links: [] })
  expect(clean.conditions.map(c => c.id)).toEqual([local])
  expect(clean.routes.map(r => r.id)).toEqual([route])
  expect(clean.labReady).toBe(false)
  expect(clean).not.toHaveProperty('setup')
  expect(clean.clues.find(n => n.id === node)).toBeUndefined()
  expect((await m.post(annotate)).status).toBe(404)
  expect(JSON.stringify(await (await m.post(annotate, noteId)).json())).not.toContain(privateText)
  await runInDurableObject(m.stub, (_, ctx) => {
    const jobs = ctx.storage.sql.exec("SELECT status FROM cross_store_job WHERE kind='revoke_reference' AND target_scope_id=?", user).toArray()
    expect(jobs).toEqual([{ status: 'done' }])
    expect(ctx.storage.sql.exec('SELECT seq,event_type FROM event_log WHERE scope_id=?', m.id).toArray())
      .toEqual([{ seq: result.data.seq, event_type: 'snapshot' }])
  })
  await runInDurableObject(visitor, (_, ctx) => {
    expect(ctx.storage.sql.exec('SELECT status FROM authorization_record WHERE authorization_id=?', otherGrant).one().status).toBe('authorized')
    expect(ctx.storage.sql.exec('SELECT status FROM authorization_record WHERE authorization_id=?', grant).one().status).toBe('revoked')
  })
}, 15_000)

it.each(scenes)('AT07 $scenario 访客授权投递故障可从同一持久作业恢复', async scene => {
  const m = await openMatter(scene), grant = uuidv7()
  const user = await runInDurableObject(m.stub, (_, ctx) =>
    String(ctx.storage.sql.exec('SELECT user_id FROM matter_state WHERE matter_id=?', m.id).one().user_id))
  const bindings = env as unknown as Env
  const visitor = bindings.VISITORS.getByName(user)
  await runInDurableObject(visitor, (_, ctx) => {
    const now = Date.now()
    ctx.storage.sql.exec(`INSERT INTO authorization_record(authorization_id,user_id,purpose,judgment_id,version_id,matter_id,scope_json,status,authorized_at,created_at)
      VALUES(?,?,'exploration_context','j','v',?,'{}','authorized',?,?)`, grant, user, m.id, now, now)
  })
  await runInDurableObject(m.stub, async (_, ctx) => {
    const sql = ctx.storage.sql
    const id = enqueueJob(sql, 'revoke_reference', user, { matterId: m.id, authorizationId: grant })
    const unavailable = { VISITORS: { getByName: () => ({ fetch: async () => new Response(null, { status: 503 }) }) } } as unknown as Env
    await expect(flushBoardRevocations(sql, unavailable, m.id)).rejects.toThrow()
    expect(sql.exec('SELECT status,attempt_count FROM cross_store_job WHERE job_id=?', id).one()).toEqual({ status: 'pending', attempt_count: 1 })
    await flushBoardRevocations(sql, bindings, m.id, true)
    expect(sql.exec('SELECT status FROM cross_store_job WHERE job_id=?', id).one().status).toBe('pending')
    sql.exec('UPDATE cross_store_job SET next_attempt_at=? WHERE job_id=?', Date.now()-1, id)
    await flushBoardRevocations(sql, bindings, m.id, true)
    expect(sql.exec('SELECT status FROM cross_store_job WHERE job_id=?', id).one().status).toBe('done')
  })
  await runInDurableObject(visitor, (_, ctx) => {
    expect(ctx.storage.sql.exec('SELECT status FROM authorization_record WHERE authorization_id=?', grant).one().status).toBe('revoked')
  })
})
