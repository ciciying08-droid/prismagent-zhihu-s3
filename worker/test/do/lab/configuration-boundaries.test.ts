import { configureFixture, labMembership } from '../helpers/seed-lab'
import { runInDurableObject } from 'cloudflare:test'
import { expect, it } from 'vitest'
import { UUID_V7_PATTERN } from '@prism/shared/domain/id'
import { V2LabPlans, V2LabValues, V2LabVariables } from '@prism/shared/domain/lab'
import { scenarioGuides } from '@prism/shared/domain/scenarios'
import type { Matter, OfflineCondition } from '@prism/shared/domain/types'
import { askSpec } from '../../../src/modules/b5/assistant'
import { judgmentSnapshot } from '../../../src/modules/b6/judgment-snapshot'
import { uuidv7 } from '../../../src/lib/ids'
import { accepted, openMatter, scenes } from '../dialogue/context-fixture'
import { matterEvents } from '../helpers/matter-events'

type Fixture = Awaited<ReturnType<typeof openMatter>>
const condition = (id: string, label: string): OfflineCondition => ({ id, label, values: ['成立', '未成立'], verified: null })

async function patch(f: Fixture, command: object, revision?: number) {
  const { data } = await accepted(await f.post(command, undefined, revision ?? (await f.snapshot()).seq))
  for await (const frame of matterEvents(f.cookie, f.id, data.seq - 1)) {
    if (frame.type !== 'patch' || frame.seq !== data.seq) throw Error('未收到本次提交的补丁')
    return frame.set
  }
  throw Error('未收到事项事件')
}

async function errorReason(response: Response, status: number, reason: string) {
  expect(response.status).toBe(status)
  expect(await response.json()).toMatchObject({ error: { details: { reason } } })
}

function reviewedConditions(m: Matter) {
  const guide = scenarioGuides[m.scenario]
  const variables = V2LabVariables(m, guide)
  return V2LabPlans(m, guide, variables, V2LabValues(m, variables))[0].conditions.join(' ')
}

it.each(scenes)('AT08 $scenario 只接纳已认可路线，保留登记编号并校验条数上下界', async scene => {
  const f = await openMatter(scene)
  const old = await f.post({type:'setup',routes:[{id:'old',text:'旧路线'}],conditions:[]})
  expect(old.status).toBe(400)
  expect(await old.json()).toMatchObject({error:{details:{field:'routes',reason:'use_route_command'}}})
  const full = await labMembership(f, {
    routes: [scene.route, '另一方案', '自填方案', '第四条路'].map(text=>({text})),
    conditions: Array.from({length:9},(_,i)=>condition('c'+i,'自填条件'+i)),
  })
  const minimal = await patch(f,{...full,routeIds:full.routeIds.slice(0,2),conditionIds:full.conditionIds.slice(0,1)})
  expect(minimal).toMatchObject({routes:full.routeIds.slice(0,2).map(id=>({id})),conditions:[{id:full.conditionIds[0]}],labReady:true})
  expect(minimal).not.toHaveProperty('setup')
  const valid = {...full,routeIds:full.routeIds.slice(0,3),conditionIds:full.conditionIds.slice(0,8)}
  const expanded = await patch(f,valid)
  expect(expanded.routes?.map(r=>r.id)).toEqual(valid.routeIds)
  expect(expanded.conditions?.map(c=>c.id)).toEqual(valid.conditionIds)
  expect([...valid.routeIds,...valid.conditionIds].every(id=>new RegExp(UUID_V7_PATTERN).test(id))).toBe(true)
  const before = await f.snapshot()
  for (const routeIds of [full.routeIds.slice(0,1),full.routeIds]) {
    await errorReason(await f.post({...valid,routeIds},undefined,before.seq),422,'route_count')
  }
  await errorReason(await f.post({...valid,conditionIds:full.conditionIds},undefined,before.seq),422,'condition_limit')
  expect(await f.snapshot()).toEqual(before)
})

it.each(scenes)('AT08 $scenario 条件退场再重入按文字转换全部历史值，单帧清除失效的核实和整组前提', async scene => {
  const f = await openMatter(scene)
  const setup = { type: 'configure', routes: [{ id: 'r', text: scene.route }, { id: 's', text: '自填路线' }],
    conditions: [condition('c', scene.label), condition('d', '可投入时间')] }
  const membership = await labMembership(f,setup)
  const initial = await patch(f,membership)
  const [c, other] = initial.conditions!
  const routes = initial.routes!, node = uuidv7(), reason = uuidv7()
  // T07 的可见节点和一条已经由用户改挂两个前提的理由。
  await runInDurableObject(f.stub, (_, ctx) => {
    const sql = ctx.storage.sql, now = Date.now()
    sql.exec(`INSERT INTO strata_node(node_id,matter_id,kind,depth,origin,text,status,condition_id,created_at,updated_at)
      VALUES(?,?,'cause','middle','ai',?,'candidate',?,?,?)`, node, f.id, scene.label, c.id, now, now)
    sql.exec(`INSERT INTO lab_reason(reason_id,matter_id,route_id,text,origin,revision,sort_order,created_at,updated_at)
      VALUES(?,?,?,'两个前提都成立时可行','user',2,0,?,?)`, reason, f.id, routes[0].id, now, now)
    for (const id of [c.id, other.id]) sql.exec('INSERT INTO reason_condition VALUES(?,?,0)', reason, id)
  })
  await accepted(await f.post({ type: 'labValue', id: c.id, value: 1 }))
  await accepted(await f.post({ type: 'correct', condition: c.id, value: 0 }, undefined, 1))
  await accepted(await f.post({ type: 'correct', condition: c.id, value: 1 }, undefined, 2))
  const last = (await f.snapshot()).corrections[1].id
  await accepted(await f.post({ type: 'undo', id: last }, undefined, 3))
  const retired = await patch(f, { ...membership, conditionIds:[other.id] })
  expect(retired.reasons![0].links).toHaveLength(2)
  expect(retired.conditions!.map(row => row.id)).toEqual([other.id])
  expect((await f.post({ type: 'labValue', id: c.id, value: 0 })).status).toBe(404)
  const reentered = { ...c, values: ['未成立', '成立'], label: scene.label + '（复核）' }
  await accepted(await f.post({type:'condition',op:'edit',id:c.id,label:reentered.label,values:reentered.values},undefined,4))
  await patch(f,membership)
  const swapped = await f.snapshot()
  expect(swapped).toMatchObject({
    conditions: [{ id: c.id, verified: 1, revision: 5 }, { id: other.id }],
    facts: { [c.id]: { verified: 1, revision: 5 } }, values: { [c.id]: 1 }, labV2: { baseline: { [c.id]: 1 } },
    clues: [{ id: node, conditionLabel: reentered.label, conditionOptions: reentered.values, conditionRevision: 5 }],
    corrections: [{ previous: null, previousValue: 0, value: 1, undone: false }, { previous: 1, previousValue: 1, value: 0, undone: true }],
  })
  expect(swapped.reasons![0].links).toEqual(expect.arrayContaining([{ condition: c.id, value: 1 }, { condition: other.id, value: 0 }]))
  const cleared = await patch(f, {type:'condition',op:'edit',id:c.id,label:reentered.label,values:['未成立','其他安排']},5)
  expect(cleared).toMatchObject({
    facts: {}, values: { [c.id]: null }, labV2: { baseline: { [c.id]: null } },
    conditions: [{ verified: null, revision: 6 }, { id: other.id }], clues: [{ id: node, conditionRevision: 6 }],
    corrections: [{ previous: null, previousValue: 0, value: -1, undone: false }, { previous: -1, previousValue: -1, value: 0, undone: true }],
    reasons: [{ id: reason, links: [] }],
  })
  expect(cleared.facts).toEqual({})
  await accepted(await f.post({ type: 'labValue', id: c.id, value: 0 }))
  await patch(f,{...membership,conditionIds:[other.id]})
  const resumed = await patch(f,membership)
  expect(resumed.values![c.id]).toBe(0)
  expect(resumed.labV2!.baseline[c.id]).toBeNull()
  expect(resumed.reasons![0].links).toEqual([])
  await errorReason(await f.post({ type: 'undo', id: cleared.corrections![0].id }, undefined, 6), 422, 'undo_unavailable')
})

it.each(scenes)('AT08 $scenario 公开周数拨值实时重算，只采用输入的方案和事实', async scene => {
  const f = await openMatter({ ...scene, topic: scenarioGuides[scene.scenario].prompt })
  const routes = [{ id: 'r', text: '自填的方向甲' }, { id: 's', text: '自填的方向乙' }]
  await accepted(await configureFixture(f, {routes, conditions:[condition('c',scene.label)]}))
  const metric = (key: string, value: number) => f.post({ type: 'labValue', id: 'metric/' + key, value })
  const career = scene.scenario === 'career'
  if (career) await accepted(await metric('mentor', 4))
  else for (const [id, n] of [['collect', 3], ['analyze', 3], ['write', 2]] as const) await accepted(await metric(id, n))
  expect(reviewedConditions(await f.snapshot())).toContain(career ? '缺口 4 周' : '合计 8 周，在 8 周期限内')
  await accepted(await metric(career ? 'mentor' : 'write', career ? 8 : 3))
  const state = await f.snapshot()
  expect(reviewedConditions(state)).toContain(career ? '能覆盖约 8 周' : '合计 9 周，超出 8 周期限 1 周')
  expect(state.routes.map(row => row.text)).toEqual(routes.map(row => row.text))
  expect(state.reasons).toEqual([])
  expect(state.facts).toEqual({})
  await errorReason(await metric(career ? 'ramp' : 'deadline', 1), 422, 'condition_verified')
  expect(await runInDurableObject(f.stub, (_, ctx) => ctx.storage.sql.exec('SELECT COUNT(*) AS n FROM gen_task').one().n)).toBe(1)
})

it.each(scenes)('AT08 $scenario 非样例不写入周数，旧变量也不进入当前对照或 A5', async scene => {
  const f = await openMatter(scene)
  await accepted(await configureFixture(f,{routes:[{text:'方向甲'},{text:'方向乙'}],conditions:[condition('c','能否获得协作支持')]}))
  const metric = scenarioGuides[scene.scenario].metrics.find(row => row.fixed !== undefined)!
  await runInDurableObject(f.stub, (_, ctx) => {
    const sql = ctx.storage.sql, now = Date.now()
    expect(sql.exec("SELECT variable_id FROM lab_variable WHERE origin='metric'").toArray()).toEqual([])
    sql.exec(`INSERT INTO lab_variable(variable_id,matter_id,origin,metric_key,label,kind,spec_json,current_value_json,
      baseline_value_json,fixed_value_json,sort_order,created_at,updated_at) VALUES(?,?,'metric',?,?,'number','{}','8','8','8',0,?,?)`,
      uuidv7(), f.id, metric.id, metric.label, now, now)
  })
  const matter = await f.snapshot()
  expect(matter.metrics).toEqual({})
  expect(Object.keys(matter.labV2!.baseline).some(id => id.startsWith('metric/'))).toBe(false)
  expect(V2LabVariables(matter, scenarioGuides[matter.scenario]).some(variable => variable.id.startsWith('metric/'))).toBe(false)
  expect((await f.post({ type: 'labValue', id: 'metric/' + metric.id, value: 1 })).status).toBe(404)
  const { data: { taskId } } = await accepted(await f.post({ type: 'assist', mode: 'ask', place: 'lab', text: '目前还需要核实什么？' }))
  await runInDurableObject(f.stub, (_, ctx) => {
    const target = String(ctx.storage.sql.exec('SELECT target_id FROM gen_task WHERE task_id=?', taskId).one().target_id)
    expect(JSON.stringify(askSpec(ctx.storage.sql, f.id, target, uuidv7()).state)).not.toContain('metric/')
    const saved = judgmentSnapshot(ctx.storage.sql, f.id, {
      stance: '先核实情况', reasons: [{ id: 'own', text: '还有条件待核实' }],
      conditions: [], next: '', confidence: '',
    })
    expect(JSON.stringify(saved.snapshot.experiment)).not.toContain('metric/')
  })
  await f.wait(taskId)
})

it('AT08 旧工作台按节点别名保留路线、条件和已改理由，只给接纳的勾选来源补前提', async () => {
  const f = await openMatter(scenes[0])
  const routeNode = uuidv7(), conditionNode = uuidv7(), excluded = uuidv7(), reasonNode = uuidv7()
  const route = uuidv7(), cond = uuidv7(), reason = uuidv7(), manual = uuidv7()
  await runInDurableObject(f.stub, (_,ctx) => {
    const sql = ctx.storage.sql, now = Date.now()
    for (const [id, kind, label, picked] of [[routeNode, 'route', '原方案', 1], [conditionNode, 'cause', '带教', 1],
      [excluded, 'blind', '配置中已排除', 1], [reasonNode, 'cause', '我陈述过的理由', 0]] as const) {
      sql.exec(`INSERT INTO strata_node(node_id,matter_id,kind,depth,origin,text,status,is_picked,created_at,updated_at)
        VALUES(?,?,?,'middle','user',?,'accepted',?,?,?)`, id, f.id, kind, label, picked, now, now)
    }
    sql.exec(`INSERT INTO matter_route(route_id,matter_id,label,status,origin,sort_order,created_at,updated_at)
      VALUES(?,?,'原方案','accepted','user',0,?,?)`,route,f.id,now,now)
    sql.exec('UPDATE strata_node SET route_id=? WHERE node_id=?',route,routeNode)
    sql.exec(`INSERT INTO lab_condition(condition_id,matter_id,node_id,label,value_a,value_b,current_value,verified_value,
      origin,sort_order,created_at,updated_at) VALUES(?,?,?,'带教','已安排','待安排',1,1,'ai',0,?,?)`, cond, f.id, conditionNode, now, now)
    sql.exec('UPDATE strata_node SET condition_id=? WHERE node_id=?',cond,conditionNode)
    for (const [id, revision] of [[reason, 1], [manual, 2]] as const) {
      sql.exec(`INSERT INTO lab_reason(reason_id,matter_id,node_id,route_id,text,origin,revision,sort_order,created_at,updated_at)
        VALUES(?,?,?,?,'我陈述过的理由','user',?,0,?,?)`, id, f.id, reasonNode, route, revision, now, now)
    }
    sql.exec("INSERT INTO node_basis VALUES(?,?,'reason')", conditionNode, reasonNode)
  })
  const extra = await labMembership(f, {routes:[{text:'新增路线'}],conditions:[]})
  const original = {type:'configure',routeIds:[route,...extra.routeIds],conditionIds:[cond]}
  expect((await f.post({...original,routeIds:[route,route]},undefined,(await f.snapshot()).seq)).status).toBe(422)
  await accepted(await f.post({type:'route',op:'rename',id:route,label:'原方案更新'},undefined,1))
  const restored = await patch(f,original)
  expect(restored.routes![0].id).toBe(route)
  expect(restored.conditions![0]).toMatchObject({ id: cond, verified: 1 })
  expect(restored.labV2!.baseline[cond]).toBe(1)
  expect(restored.reasons!.find(r => r.id === reason)!.links).toEqual([{ condition: cond, value: 0 }])
  expect(restored.reasons!.find(r => r.id === manual)!.links).toEqual([])
  expect(restored.reasons!.map(r => r.text)).not.toContain('配置中已排除')
  await patch(f,{type:'condition',op:'edit',id:cond,label:'带教',values:['替代安排','待安排']},1)
  const repeated = await patch(f,original)
  expect(repeated.reasons!.find(r => r.id === reason)!.links).toEqual([])
})
