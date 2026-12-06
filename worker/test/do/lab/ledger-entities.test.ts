import { runInDurableObject } from 'cloudflare:test'
import { expect, test } from 'vitest'
import { V2LabPlans, V2LabValues, V2LabVariables, scenarioGuides } from '@prism/shared/domain'
import { accepted, openMatter } from '../dialogue/context-fixture'
import { applyLedgerOps } from '../../../src/modules/b2/ledger-ops'
import { classificationGuard } from '../../../src/modules/b2/fact-classification'
import type { A1Chat } from '@prism/shared'
import { matterEvents } from '../helpers/matter-events'

type OpenMatter = Awaited<ReturnType<typeof openMatter>>

async function add(matter: OpenMatter,label: string) {
  const prior = (await matter.snapshot()).routeLedger.find(r=>r.label===label)
  if (prior) return prior
  await accepted(await matter.post({type:'route',op:'add',label},undefined,0))
  return (await matter.snapshot()).routeLedger.find(r=>r.label===label)!
}

test.each([
  ['research', '养狗还是养猫', ['养狗', '养猫']],
  ['research', '读研还是就业', ['保研', '考研', '秋招']],
  ['career', '大厂后端还是国企技术岗', ['大厂后端', '国企技术岗']],
  ['career', '转产品还是留在运营', ['转产品', '留在运营']],
] as const)('台账 %s · %s，只勾条件也按同一编号带入岔路', async (scenario, topic, labels) => {
  const matter = await openMatter({scenario,topic})
  const initial = await matter.snapshot()
  if (topic==='读研还是就业') {
    for (const route of initial.routeLedger) {
      await accepted(await matter.post({type:'route',op:'withdraw',id:route.id},undefined,route.revision))
    }
  }
  const ids: string[] = []
  for (const label of labels) ids.push((await add(matter,label)).id)
  await accepted(await matter.post({type:'route',op:'lean',id:ids.at(-1)},undefined,1))
  await runInDurableObject(matter.stub,(_,ctx)=>{
    ctx.storage.sql.exec(`INSERT INTO lab_condition(condition_id,matter_id,label,detail,value_a,value_b,status,origin,sort_order,created_at,updated_at)
      VALUES('time',?,'时间安排','每周可以安排足够时间','足够','不足','candidate','ai',0,1,1)`,matter.id)
    ctx.storage.sql.exec(`INSERT INTO strata_node(node_id,matter_id,kind,depth,origin,status,text,is_picked,layer,condition_id,created_at,updated_at)
      VALUES('variable',?,'cause','middle','ai','candidate','每周可以安排足够时间',1,'variable','time',1,1)`,matter.id)
  })
  expect(await matter.snapshot()).toMatchObject({labEntry:{mode:'auto',routeIds:[ids.at(-1), ...ids.slice(0,-1)]}})
  await accepted(await matter.post({type:'labCarry'}))
  const snapshot = await matter.snapshot()
  expect(snapshot.routes.map(route => route.id)).toEqual([ids.at(-1), ...ids.slice(0,-1)])
  expect(snapshot.conditions).toMatchObject([{id:'time',label:'时间安排',values:['足够','不足'],status:'accepted'}])
  expect(snapshot.seq).toBeGreaterThan(initial.seq)
})

test('不足两条给出补路入口，超过三条要求选择并校验修订号',async()=>{
  const matter=await openMatter({scenario:'research',topic:'如何安排学期项目'})
  const first=await add(matter,'小组作业')
  expect((await matter.snapshot()).labEntry).toMatchObject({mode:'needMore',routeIds:[first.id]})
  expect((await matter.post({type:'labCarry'})).status).toBe(422)
  const second=await add(matter,'独立项目')
  await accepted(await matter.post({type:'labCarry'}))
  expect((await matter.snapshot()).routes.map(r=>r.id)).toEqual([first.id,second.id])
  const third=await add(matter,'线上合作')
  const fourth=await add(matter,'校企合作')
  await accepted(await matter.post({type:'route',op:'lean',id:fourth.id},undefined,fourth.revision))
  const now=await matter.snapshot()
  expect(now.labEntry).toEqual({mode:'pick',routeIds:[fourth.id,first.id,second.id]})
  const cmd={type:'labRoutes',routeIds:[fourth.id,third.id]}
  expect((await matter.post(cmd,undefined,now.seq-1)).status).toBe(409)
  await accepted(await matter.post(cmd,undefined,now.seq))
  expect((await matter.snapshot()).routes.map(r=>r.id)).toEqual([fourth.id,third.id])
})

test('逐字找不到的路线仅为候选，加入后才达到生成门槛',async()=>{
  const matter=await openMatter({scenario:'career',topic:'这一年要想清楚职业安排'})
  await runInDurableObject(matter.stub,(_,ctx)=>{
    const sql=ctx.storage.sql
    sql.exec('UPDATE matter_state SET understanding=60 WHERE matter_id=?',matter.id)
    const source=sql.exec("SELECT message_id,text FROM message WHERE matter_id=? AND role='user' LIMIT 1",matter.id).one()
    const op:A1Chat['ledger_ops'][number]={op:'add_route',slot:'',route_quote:'',route_id:'',label:'转入研发岗',detail:'',quote:'转到研发岗',
      source_message_id:String(source.message_id),condition:{label:'',values:[],effects:[]}}
    applyLedgerOps(sql,matter.id,'test',[op],new Map([[String(source.message_id),String(source.text)]]),
      String(source.message_id),classificationGuard(sql,matter.id),Date.now())
  })
  const [candidate]=(await matter.snapshot()).routeLedger
  expect(candidate).toMatchObject({status:'candidate',origin:'ai'})
  expect(candidate.quote).toBeUndefined()
  expect((await matter.post({type:'board'})).status).toBe(422)
  await accepted(await matter.post({type:'route',op:'accept',id:candidate.id},undefined,candidate.revision))
  expect(await matter.snapshot()).toMatchObject({understandingEnough:true,known:{routes:'转入研发岗'}})
})

test('条件取值改变路线结果，手动改影响沿用条件编号并增加修订',async()=>{
  const matter=await openMatter({scenario:'career',topic:'决定下一年的去向'})
  const a=await add(matter,'读研')
  const b=await add(matter,'就业')
  await runInDurableObject(matter.stub,(_,ctx)=>ctx.storage.sql.exec(`INSERT INTO lab_condition
    (condition_id,matter_id,label,value_a,value_b,status,origin,sort_order,created_at,updated_at)
    VALUES('master',?,'岗位学历','要求硕士','不限学历','accepted','ai',0,1,1)`,matter.id))
  await accepted(await matter.post({type:'configure',routeIds:[a.id,b.id],conditionIds:['master']},undefined,(await matter.snapshot()).seq))
  let condition=(await matter.snapshot()).conditions[0]
  for (const [value,effect,note] of [[0,'favor','硕士符合要求'],[1,'none','可以直接投递']] as const) {
    await accepted(await matter.post({type:'conditionEffect',conditionId:condition.id,routeId:a.id,value,effect,note},undefined,condition.revision))
    condition=(await matter.snapshot()).conditions[0]
  }
  const plan=async()=>{
    const state=await matter.snapshot()
    const guide=scenarioGuides.career, variables=V2LabVariables(state,guide)
    return V2LabPlans(state,guide,variables,V2LabValues(state,variables))[0]
  }
  await accepted(await matter.post({type:'labValue',id:'master',value:0}))
  const required=await plan()
  await accepted(await matter.post({type:'labValue',id:'master',value:1}))
  const flexible=await plan()
  expect(required.feasibility).not.toBe(flexible.feasibility)
  expect(required.effects).toContain('岗位学历 · 要求硕士 · 有利。硕士符合要求')
  expect(flexible.effects).toContain('岗位学历 · 不限学历 · 无影响。可以直接投递')
  expect(condition).toMatchObject({id:'master',revision:3})
})

test('自动进岔路后仍可确认 AI 条件，保留影响并按取值推演', async () => {
  const matter = await openMatter({scenario:'career',topic:'比较大厂后端和国企技术岗'})
  const a = await add(matter,'大厂后端'), b = await add(matter,'国企技术岗')
  await runInDurableObject(matter.stub,(_,ctx)=>{
    const sql=ctx.storage.sql
    const source=sql.exec("SELECT message_id,text FROM message WHERE role='user' AND matter_id=?",matter.id).one()
    const sourceId=String(source.message_id)
    const op:A1Chat['ledger_ops'][number]={op:'propose_condition',slot:'',route_quote:'',route_id:'',label:'',detail:'两份录用的答复期限能否错开',quote:'大厂后端',
      source_message_id:sourceId,condition:{label:'答复期限',values:['可错开','重叠'],effects:[
        {route_id:b.id,value_index:0,effect:'favor',note:'可以等到另一份结果'},
        {route_id:b.id,value_index:1,effect:'against',note:'可能需要提前决定'},
      ]}}
    applyLedgerOps(sql,matter.id,'test',[op],new Map([[sourceId,String(source.text)]]),sourceId,classificationGuard(sql,matter.id),Date.now())
  })
  await accepted(await matter.post({type:'labCarry'}))
  const before=await matter.snapshot()
  const [candidate]=before.conditions
  expect(candidate).toMatchObject({status:'candidate',label:'答复期限',revision:1,values:['可错开','重叠'],effects:[
    {route:b.id,value:0,effect:'favor'}, {route:b.id,value:1,effect:'against'},
  ]})
  expect(before.values).not.toHaveProperty(candidate.id)
  await accepted(await matter.post({type:'condition',op:'edit',id:candidate.id,label:'录用答复期限',values:candidate.values},undefined,candidate.revision))
  const after=await matter.snapshot()
  expect(after.conditions).toMatchObject([{id:candidate.id,status:'accepted',label:'录用答复期限',revision:2,effects:candidate.effects}])
  expect(after.labCandidates).toEqual([])
  await accepted(await matter.post({type:'labValue',id:candidate.id,value:1}))
  const state=await matter.snapshot(), guide=scenarioGuides.career, variables=V2LabVariables(state,guide)
  expect(V2LabPlans(state,guide,variables,V2LabValues(state,variables)).find(p=>p.route.id===b.id)?.effects)
    .toContain('录用答复期限 · 重叠 · 不利。可能需要提前决定')
  expect(state.routes.map(r=>r.id)).toEqual([a.id,b.id])
})

test('刷新及续订仍能读取自定义变量及更新后的取值', async () => {
  const matter = await openMatter({scenario:'career',topic:'比较大厂后端和国企技术岗'})
  await add(matter,'大厂后端')
  const route=await add(matter,'国企技术岗')
  await accepted(await matter.post({type:'labCarry'}))
  const spec={label:'大厂答复可延期的天数',kind:'number',hint:'',initial:7,min:0,max:30,step:1,unit:'天',
    rule:{routeIds:[route.id],operator:'min',target:21}}
  await accepted(await matter.post({type:'labAdd',spec}))
  const before=await matter.snapshot()
  const variable=before.labV2!.custom[0]
  await accepted(await matter.post({type:'labValue',id:variable.id,value:23}))
  const after=await matter.snapshot()
  expect(after.labV2).toMatchObject({custom:[{id:variable.id,...spec}],values:{[variable.id]:23},baseline:{[variable.id]:7}})
  for await (const event of matterEvents(matter.cookie,matter.id,before.seq)) {
    expect(event).toMatchObject({type:'patch',seq:after.seq,set:{labV2:after.labV2}})
    break
  }
})
