import { seedChecklist } from '../helpers/seed-route'
import { runInDurableObject } from 'cloudflare:test'
import { expect, it, vi } from 'vitest'
import { completionFrames, fakeCompletion, sampleOutput } from '../../../src/ai/fake'
import { accepted, openMatter } from '../dialogue/context-fixture'

vi.mock('../../../src/ai/fake', { spy: true })
const topic = '我在养狗和养猫之间选择，每天只有半小时。'

it('路线和条件沿用原编号，关联能撤回和改写',async()=>{
  vi.mocked(fakeCompletion).mockImplementation(spec=>{
    if (spec.kind==='A3' && spec.batch===1) {
      const state=spec.state as {existing_nodes:{id:string;text:string}[];routes:{id:string;label:string}[]}
      const cat=state.existing_nodes.find(n=>n.text==='养猫')!
      const dog=state.existing_nodes.find(n=>n.text==='养狗')!
      const quote='每天只有半小时'
      const long='结束每天的工作之后能否抽出时间照看宠物，需要查看一周实际安排'
      const node=(text:string,label:string,basis_ids:string[],route?:string)=>({
        kind:'cause',depth:'middle',layer_hint:label?'variable':'assumption',text,quote,how_to_verify:'连续记录一周',
        reason_id:'',basis_ids,material_ids:[],depends_on_condition:{condition_id:'',label,values:label?['有','无']:[],
          effects:route?[{route_id:route,value_index:0,effect:'favor',note:'可以安排。'},
            {route_id:route,value_index:1,effect:'against',note:'目前没时间。'}]:[]}})
      return completionFrames(spec,{nodes:[
        node(long,'下班后能否安排半小时陪伴时间',[cat.id],state.routes.find(r=>r.label==='养猫')!.id),
        node('养狗需要外出活动','是否有遛狗时间',[dog.id],state.routes.find(r=>r.label==='养狗')!.id),
        node('比较夜间活动规律','',[]),node('了解社区动物规定','',[]),
      ]})
    }
    return completionFrames(spec,sampleOutput(spec))
  })
  const f=await openMatter({scenario:'research',topic})
  await runInDurableObject(f.stub,(_,ctx)=>{
    const sql=ctx.storage.sql
    sql.exec('UPDATE matter_state SET understanding=60')
    const source=String(sql.exec("SELECT message_id FROM message WHERE matter_id=? AND role='user' LIMIT 1",f.id).one().message_id)
    seedChecklist(sql,f.id,'routes','养狗 / 养猫',source,Date.now())
  })
  await accepted(await f.post({type:'board'}))
  await expect.poll(async()=> (await f.snapshot()).clues.some(c=>c.text==='养狗需要外出活动')).toBe(true)
  const board=await f.snapshot()
  const variable=board.clues.find(c=>c.text.startsWith('结束每天'))!
  const cat=board.routeLedger.find(c=>c.label==='养猫')!, dog=board.routeLedger.find(c=>c.label==='养狗')!
  expect(variable.conditionLabel!.length).toBeLessThanOrEqual(12)
  await accepted(await f.post({type:'clue',op:'pick',id:variable.id}))
  await accepted(await f.post({type:'labCarry'}))
  const lab=await f.snapshot()
  expect(lab.routes.map(r=>r.id)).toEqual([dog.id,cat.id])
  expect(lab.conditions.filter(c=>c.status==='accepted')).toMatchObject([{id:variable.condition,label:variable.conditionLabel,values:['有','无']}])
  const suggestion = lab.conditions.find(c=>c.label==='是否有遛狗时间')!
  expect(suggestion).toMatchObject({status:'candidate',effects:[{route:dog.id,value:0},{route:dog.id,value:1}]})
  await accepted(await f.post({type:'condition',op:'accept',id:suggestion.id},undefined,suggestion.revision))
  expect((await f.snapshot()).conditions.find(c=>c.id===suggestion.id)).toMatchObject({status:'accepted'})
  expect(lab.reasons).toMatchObject([{route:cat.id,text:variable.text}])
  await accepted(await f.post({type:'route',op:'withdraw',id:cat.id},undefined,cat.revision))
  const withdrawn=(await f.snapshot()).reasons[0]
  expect(withdrawn).toMatchObject({route:cat.id,associationStatus:'所属路线已撤回'})
  await accepted(await f.post({type:'linkReason',reasonId:withdrawn.id,routeId:dog.id},undefined,withdrawn.revision))
  const linked=(await f.snapshot()).reasons[0]
  await accepted(await f.post({type:'reason',op:'edit',id:linked.id,text:'下班后基本抽不出时间'},undefined,linked.revision))
  expect((await f.snapshot()).reasons).toMatchObject([{route:'',text:'下班后基本抽不出时间',associationStatus:'待关联'}])
})

it('改写主张即移除旧支持，只重核受影响的材料并按新结论计数',async()=>{
  const supporting='邻居实际每天用半小时陪猫。'
  let changeChecked = false
  const rechecked: string[][] = []
  vi.mocked(fakeCompletion).mockImplementation(spec=>{
    if(spec.kind!=='A2') return completionFrames(spec,sampleOutput(spec))
    const claims=(spec.state as {claims:{id:string,text:string}[]}).claims
    const cat=claims.find(c=>c.text===(changeChecked ? '养一匹马' : '养猫'))
    if (changeChecked) rechecked.push(spec.blocks.map(b=>b.text))
    return completionFrames(spec,{items:spec.blocks.flatMap(b=>b.text===supporting && cat ? [{
      material_id:b.id, claim_id:cat.id, relation:changeChecked ? 'limits' : 'supports', headline:'猫可以获得日常陪伴',
      supports:'养猫的陪伴时间可安排', does_not_support:'不证明人人适用',
      missing_conditions:[], quote:supporting,object_scope:'一位邻居',
    }]:[])})
  })
  const f=await openMatter({scenario:'research',topic})
  await runInDurableObject(f.stub,(_,ctx)=>{
    const s=ctx.storage.sql
    s.exec('UPDATE matter_state SET understanding=60')
    const source=String(s.exec("SELECT message_id FROM message WHERE matter_id=? AND role='user' LIMIT 1",f.id).one().message_id)
    seedChecklist(s,f.id,'routes','养狗 / 养猫',source,Date.now())
    ctx.storage.kv.delete('boardSearchLatest')
  })
  await accepted(await f.post({type:'material',text:supporting}))
  await accepted(await f.post({type:'material',text:'无关的文献参考内容'}))
  await accepted(await f.post({type:'board'}))
  await expect.poll(async()=> (await f.snapshot()).clues.flatMap(n=>n.materials).filter(e=>e.relation==='支持').length).toBeGreaterThan(0)
  await expect.poll(async()=> runInDurableObject(f.stub,(_,ctx)=>ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM gen_task WHERE chain_id IS NOT NULL AND status IN ('pending','running','uncertain')").one().n)).toBe(0)
  const cat=(await f.snapshot()).clues.find(c=>c.text==='养猫')!
  expect(cat.materials.find(card=>card.quote===supporting)?.relation).toBe('支持')
  const route=(await f.snapshot()).routeLedger.find(r=>r.id===cat.routeId)!
  changeChecked=true
  await accepted(await f.post({type:'clue',op:'edit',id:cat.id,text:'养一匹马'},undefined,cat.revision))
  const live = async () => (await f.snapshot()).clues.find(c=>c.id===cat.id)!
  const edited = await live()
  expect(edited.materials.filter(card => card.relation === '支持')).toHaveLength(0)
  expect(edited.text).toBe('养一匹马')
  expect((await f.snapshot()).routeLedger.find(r=>r.label==='养一匹马')).toMatchObject({id:route.id,revision:route.revision+1})
  expect(edited.materials.find(card=>card.quote===supporting)).toMatchObject({relation:'待复核',supports:''})
  await expect.poll(async()=> (await live()).materials.find(card=>card.quote===supporting)?.relation, { timeout: 8000 }).toBe('限定')
  expect(rechecked).toEqual([[supporting]])
  expect(await runInDurableObject(f.stub,(_,ctx)=>ctx.storage.sql.exec(`
    SELECT r.claim_revision,n.revision,t.chain_id FROM evidence_relation r
    JOIN strata_node n ON n.node_id=r.claim_node_id JOIN gen_task t ON t.task_id=r.recheck_task_id
    WHERE n.node_id=? AND r.recheck_task_id IS NOT NULL`,cat.id).one())).toEqual({claim_revision:cat.revision!+1,revision:cat.revision!+1,chain_id:null})
  await accepted(await f.post({type:'clue',op:'remove',id:cat.id}))
  expect((await f.snapshot()).clues.flatMap(n=>n.materials).filter(e=>e.relation==='限定')).toHaveLength(0)
})

it('确认理由变化后，只把旧理由关联的材料交给新的节点核对', async () => {
  const oldReason = '养猫需要较少的出门时间'
  const newReason = '需要每天有时间到户外'
  const material = '这个家庭每天到户外遛狗。'
  vi.mocked(fakeCompletion).mockImplementation(spec => {
    if (spec.kind !== 'A2') return completionFrames(spec, sampleOutput(spec))
    const [claim] = (spec.state as { claims: { id: string; text: string }[] }).claims
    return completionFrames(spec, { items: spec.blocks.map(block => ({
      material_id: block.id, claim_id: claim.id, relation: claim.text === oldReason ? 'supports' : 'contradicts',
      headline: '户外活动安排', supports: '仅这个家庭的时间安排', does_not_support: '', missing_conditions: [],
      object_scope: '一个家庭', quote: material,
    })) })
  })
  const f = await openMatter({ scenario: 'research', topic })
  await runInDurableObject(f.stub, (_, ctx) => ctx.storage.sql.exec(`INSERT INTO strata_node
    (node_id,matter_id,layer,kind,depth,origin,said,status,text,created_at,updated_at)
    VALUES('old-reason',?,'claim','cause','surface','user','reason','accepted',?,1,1)`, f.id,oldReason))
  const { data } = await accepted(await f.post({ type: 'material', text: material }))
  await f.wait(data.taskId)
  expect((await f.snapshot()).clues.find(clue => clue.id === 'old-reason')?.materials[0]?.relation).toBe('支持')
  await runInDurableObject(f.stub, (_, ctx) => ctx.storage.sql.exec(`INSERT INTO pending_change
    (change_id,matter_id,from_node_id,from_text,to_text,quote,source_message_id,status,created_at)
    SELECT 'card',matter_id,'old-reason',?,?,?,message_id,'pending',1 FROM message
    WHERE matter_id=? AND slot='topic' AND role='user' LIMIT 1`, oldReason,newReason,newReason,f.id))
  await accepted(await f.post({ type: 'resolvePendingChange', id: 'card', decision: 'confirm' }, undefined, 1))
  const reasons = async () => (await f.snapshot()).clues.filter(clue => clue.said === '理由')
  expect(await reasons()).toMatchObject([
    { text: oldReason, status: '不相关', materials: [{ relation: '无法判断' }] },
    { text: newReason, status: '已认可', materials: [{ relation: '待复核' }] },
  ])
  await expect.poll(async () => (await reasons()).find(clue => clue.text === newReason)?.materials[0]?.relation,
    { timeout: 8000 }).toBe('反驳')
})

it('用户将理由从待关联挂到 B 路，保存情景保留稳定编号',async()=>{
  vi.mocked(fakeCompletion).mockImplementation(spec=>completionFrames(spec,sampleOutput(spec)))
  const f=await openMatter({scenario:'research',topic})
  await accepted(await f.post({type:'route',op:'add',label:'养狗'},undefined,0))
  await accepted(await f.post({type:'route',op:'add',label:'养猫'},undefined,0))
  const own='晚上更适合在家陪伴宠物'
  await runInDurableObject(f.stub,(_,ctx)=>ctx.storage.sql.exec(`INSERT INTO checklist_item
    (matter_id,slot,value_text,status,origin,updated_at) VALUES(?,'reason',?,'confirmed','answer',1)`,f.id,own))
  await accepted(await f.post({type:'labCarry'}))
  const ready=await f.snapshot(), reason=ready.reasons[0], routeId=ready.routes[1].id
  expect(reason).toMatchObject({text:own,associationStatus:'待关联'})
  const command={type:'linkReason',reasonId:reason.id,routeId}
  expect((await f.post({...command,routeId:'missing'},undefined,reason.revision)).status).toBe(404)
  await accepted(await f.post(command,undefined,reason.revision))
  expect((await f.post(command,undefined,reason.revision)).status).toBe(409)
  await accepted(await f.post({type:'labSaveScenario',name:'归到 B 后'}))
  expect((await f.snapshot()).pins[0].reasonRules).toMatchObject([{id:reason.id,route:routeId,text:own}])
})
