import { A3_VERSION } from '../../../src/ai/prompts/a3'
import { MAX_TOKENS } from '../../../src/ai/config'
import { env } from 'cloudflare:workers'
import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { MODEL_TOOL_DEFINITIONS, type A3 } from '@prism/shared'
import { assemblePrompt } from '../../../src/ai/assemble'
import type { RunSpec } from '../../../src/ai/attempt'
import { completionFrames, fakeCompletion, sampleOutput } from '../../../src/ai/fake'
import { sendAttempt } from '../../../src/ai/pi-model'
import type { Env } from '../../../src/env'
import { boardSpec } from '../../../src/modules/b3/board-nodes'
import { finishReview, reviewSpec } from '../../../src/modules/b3/blind-review'
import { boardSourcesAllowed, boardSourcesCurrent, boardSourcesKey, boardRunAllowed, emptyBoardSources, rememberNodeSources, selectBoardSources } from '../../../src/modules/b3/board-sources'
import { uuidv7 } from '../../../src/lib/ids'
import { openMatter, scenes } from '../dialogue/context-fixture'

vi.mock('../../../src/ai/fake', { spy: true })
afterEach(() => vi.restoreAllMocks())
const bindings = env as unknown as Env

async function fixture(scene: typeof scenes[number]) {
  const m = await openMatter(scene), ref = uuidv7(), profile = uuidv7(), version = uuidv7(), judgment = uuidv7(), auth = uuidv7()
  const taskId = uuidv7(), chain = uuidv7(), profileText = scene.label + '档案专属', historical = scene.label + '历史理由',
    excluded = scene.label + '无授权的条件', paste = scene.label + '仅可作为外部材料'
  const user = await runInDurableObject(m.stub, (_, ctx) => {
    const sql = ctx.storage.sql, now = Date.now(), message = uuidv7(), source = uuidv7()
    sql.exec(`INSERT INTO profile_snapshot(matter_id,profile_id,profile_revision_number,category,text,selected_at)
      VALUES(?,?,1,'goals',?,?)`, m.id, profile, profileText, now)
    sql.exec(`INSERT INTO history_reference(reference_id,matter_id,judgment_id,version_id,authorization_id,label,scope_json,status,referenced_at)
      VALUES(?,?,?,?,?,'已引用',?,'active',?)`, ref,m.id,judgment,version,auth,
      JSON.stringify({reasons:[{id:'r',text:historical}],conditions:[{id:'c',text:excluded}]}),now)
    sql.exec("INSERT INTO message(message_id,matter_id,role,kind,text,is_done,place,created_at,updated_at) VALUES(?,?,'user','answer',?,1,'board',?,?)",
      message,m.id,paste,now,now)
    sql.exec("INSERT INTO material_source(source_id,matter_id,platform,fetch_status,created_at,updated_at) VALUES(?,?,'user','not_fetched',?,?)",
      source,m.id,now,now)
    sql.exec(`INSERT INTO evidence(evidence_id,matter_id,source_id,card_status,user_text,source_message_id,created_at,updated_at)
      VALUES(?,?,?,'user_reported',?,?,?,?)`, uuidv7(),m.id,source,paste,message,now,now)
    return String(sql.exec('SELECT user_id FROM matter_state WHERE matter_id=?',m.id).one().user_id)
  })
  const owner = bindings.VISITORS.getByName(user)
  await runInDurableObject(owner, (_,ctx) => {
    const sql = ctx.storage.sql, now = Date.now()
    sql.exec('INSERT INTO judgment_record(judgment_id,user_id,matter_id,title,last_version_number,created_at,updated_at) VALUES(?,?,?,?,1,?,?)',
      judgment,user,m.id,'另存的判断',now,now)
    sql.exec(`INSERT INTO judgment_version(version_id,judgment_id,user_id,matter_id,version_number,title,stance_text,snapshot_schema_version,snapshot_json,saved_at)
      VALUES(?,?,?,?,1,'来源判断','先核实',1,'{}',?)`,version,judgment,user,m.id,now)
    sql.exec(`INSERT INTO authorization_record(authorization_id,user_id,purpose,judgment_id,version_id,matter_id,scope_json,status,authorized_at,created_at)
      VALUES(?,?,'exploration_context',?,?,?,?,'authorized',?,?)`,auth,user,judgment,version,m.id,JSON.stringify({reasons:true,conditions:false}),now,now)
  })
  async function launch(id = taskId, chainId = chain) {
    await runInDurableObject(m.stub, async (_,ctx) => {
      const now=Date.now()
      ctx.storage.sql.exec(`INSERT INTO gen_task(task_id,matter_id,user_id,call_kind,purpose,chain_id,chain_step,status,max_attempts,deadline_at,created_at,updated_at)
        VALUES(?,?,?,'A3','board_nodes',?,'A3_1','pending',1,?,?,?)`,id,m.id,user,chainId,now+60_000,now,now)
      await ctx.storage.setAlarm(now+30_000)
    })
    await runDurableObjectAlarm(m.stub)
  }
  const revokeRemote = () => runInDurableObject(owner, (_,ctx) => {
    ctx.storage.sql.exec("UPDATE authorization_record SET status='revoked',revoked_at=? WHERE authorization_id=?",Date.now(),auth)
  })
  return { m, owner, ref, profile, profileText, historical, excluded, paste, taskId, launch, revokeRemote }
}

it.each(scenes)('AT07 $scenario A3 只用选中档案及授权的理由，撤权后在途片段与收尾均不提交', async scene => {
  const f = await fixture(scene)
  let sent: RunSpec | undefined
  const payloads: RunSpec[] = []
  let released = false
  vi.mocked(fakeCompletion).mockImplementation(spec => {
    if (spec.kind !== 'A3') return completionFrames(spec,sampleOutput(spec))
    sent = structuredClone(spec)
    payloads.push(sent)
    const sample = sampleOutput(spec) as A3
    const response = completionFrames(spec, { nodes: sample.nodes.map((node,i) => ({ ...node, text: '过期输出' + i })) })
    return new Response(new ReadableStream({ async pull(controller) {
      while (!released) await new Promise(resolve => setTimeout(resolve, 10))
      controller.enqueue(new Uint8Array(await response.arrayBuffer()))
      controller.close()
    } }), { headers: { 'content-type': 'text/event-stream' } })
  })
  await f.launch()
  try {
    await expect.poll(() => Boolean(sent), { timeout: 5000 }).toBe(true)
    const spec = sent!
    expect(spec.blocks.filter(block=>block.tag==='user_said').map(block=>block.text)).not.toContain(f.paste)
    expect(spec.manifest.profiles).toContain(f.profile)
    expect(spec.manifest.references).toContain(f.ref)
    const prompt = JSON.stringify((await assemblePrompt(spec)).messages)
    expect(prompt).toContain(f.profileText)
    expect(prompt).toContain(f.historical)
    expect(prompt).not.toContain(f.excluded)
  } finally {
    await f.revokeRemote()
    released = true
    await f.m.wait(f.taskId)
  }
  await runInDurableObject(f.m.stub, (_,ctx) => {
    expect(ctx.storage.sql.exec('SELECT status FROM gen_task WHERE task_id=?',f.taskId).one().status).toBe('failed')
    expect(ctx.storage.sql.exec('SELECT node_id FROM strata_node WHERE origin_task_id=?',f.taskId).toArray()).toEqual([])
  })
  const boundary = payloads.length
  const next = uuidv7()
  await f.launch(next, uuidv7())
  await f.m.wait(next)
  const markerHits = (list: RunSpec[]) => list.filter(spec => JSON.stringify(spec.blocks).includes(f.historical)).length
  expect(markerHits(payloads.slice(boundary))).toBe(0)
  console.info('T13_OBS '+JSON.stringify({part:'revoke-dispatch',scenario:scene.scenario,runId:payloads[0].runId,
    beforeHits:markerHits(payloads.slice(0,boundary)),afterHits:markerHits(payloads.slice(boundary)),nextTask:next,
    afterSends:payloads.length-boundary}))
}, 15_000)

it.each(scenes)('AT07 $scenario A3 预留后授权收窄时零发送、零用量', async scene => {
  const fn = MODEL_TOOL_DEFINITIONS.A3
  const spec: RunSpec = {kind:'A3',runId:uuidv7(),instructions:'',promptVersion:A3_VERSION,task:'核对',state:{},blocks:[],
    manifest:{ messages:[],nodes:[],materials:[],references:[uuidv7()],profiles:[] }}
  const body={model:'deepseek-flash',messages:['system','user','user'].map(role=>({role,content:scene.topic})),stream:true,
    stream_options:{include_usage:true},thinking:{type:'disabled'},tools:[{type:'function',function:fn}],
    tool_choice:{type:'function',function:{name:fn.name}},max_tokens:MAX_TOKENS.A3}
  let authorized=true
  const reserve=vi.fn(async()=>{ authorized=false; return {granted:true,reservedMicroCny:10} })
  const send=vi.fn(), receipt=vi.fn()
  await expect(sendAttempt(spec,new Request('https://api.deepseek.com/beta/chat/completions',{method:'POST',body:JSON.stringify(body)}),
    {reserve,authorizeSend:async()=>authorized,granted:vi.fn(),fail:vi.fn(),receipt},new AbortController().signal,send,'fake')).rejects.toThrow()
  expect(reserve).toHaveBeenCalledOnce()
  expect(send).not.toHaveBeenCalled()
  expect(receipt).toHaveBeenCalledWith({inputTokens:0,cachedInputTokens:0,outputTokens:0})
})

it.each(scenes)('AT07 $scenario 已提交节点的来源逐条复核，失效的候选保持待审', async scene => {
  const f = await fixture(scene), chain = uuidv7(), producer = uuidv7(), protectedNode = uuidv7(), safeNode = uuidv7(), placeholder = uuidv7()
  const route = uuidv7(), routeNode = uuidv7()
  const original = await runInDurableObject(f.m.stub, async (_, ctx) => {
    const sql = ctx.storage.sql, kv = ctx.storage.kv, now=Date.now()
    const source = await selectBoardSources(sql, bindings, f.m.id)
    const user = sql.exec('SELECT user_id FROM matter_state WHERE matter_id=?', f.m.id).one().user_id
    sql.exec(`INSERT INTO gen_task(task_id,matter_id,user_id,call_kind,purpose,chain_id,chain_step,status,max_attempts,deadline_at,created_at,updated_at)
      VALUES(?,?,?,'A3','board_nodes',?,'A3_2','completed',2,?,?,?)`, producer,f.m.id,user,chain,now+30_000,now,now)
    for (const [id,text] of [[protectedNode,'基于历史判断的推论'],[safeNode,'独立复核的推论']]) {
      sql.exec(`INSERT INTO strata_node(node_id,matter_id,layer,kind,depth,origin,text,status,visibility,origin_task_id,created_at,updated_at)
        VALUES(?,?,'blindspot','blind','deep','ai',?,'candidate','pending_review',?,?,?)`,id,f.m.id,text,producer,now,now)
    }
    rememberNodeSources(kv,producer,protectedNode,source)
    rememberNodeSources(kv,producer,safeNode,emptyBoardSources(f.m.id))
    sql.exec(`INSERT INTO strata_node(node_id,matter_id,layer,kind,depth,origin,text,missing_slot,status,created_at,updated_at)
      VALUES(?,?,'claim','cause','surface','pending','导航专用','reason','candidate',?,?)`,placeholder,f.m.id,now,now)
    sql.exec("INSERT INTO node_basis VALUES(?,?,'basis')",safeNode,placeholder)
    sql.exec(`INSERT INTO matter_route(route_id,matter_id,label,status,origin,sort_order,created_at,updated_at)
      VALUES(?,?,'保留当前方案','accepted','user',0,?,?)`,route,f.m.id,now,now)
    sql.exec(`INSERT INTO strata_node(node_id,matter_id,route_id,layer,kind,depth,origin,text,status,created_at,updated_at)
      VALUES(?,?,?,'claim','route','surface','user','路线','accepted',?,?)`,routeNode,f.m.id,route,now,now)
    sql.exec("INSERT INTO node_basis VALUES(?,?,'basis')",safeNode,routeNode)
    expect(reviewSpec(sql,f.m.id,chain,uuidv7(),source,kv).ids?.candidates?.sort()).toEqual([protectedNode,safeNode].sort())
    return source
  })
  await f.revokeRemote()
  await runInDurableObject(f.m.stub, async (_, ctx) => {
    const sql = ctx.storage.sql, kv = ctx.storage.kv
    expect(await boardSourcesAllowed(sql,bindings,original)).toBe(false)
    const current = await selectBoardSources(sql,bindings,f.m.id)
    const a3 = boardSpec(sql,f.m.id,producer,uuidv7(),2,current,kv)
    expect(a3.manifest.nodes).toContain(safeNode)
    expect(a3.manifest.nodes).not.toContain(protectedNode)
    expect(JSON.stringify(a3)).not.toContain('基于历史判断的推论')
    expect(JSON.stringify(a3)).not.toContain('导航专用')
    const a4 = reviewSpec(sql,f.m.id,chain,uuidv7(),current,kv)
    expect(a4.ids?.candidates).toEqual([safeNode])
    expect(a4.state).toMatchObject({ bases:[{id:routeNode,text:'保留当前方案'}] })
    expect(JSON.stringify(a4)).not.toContain(placeholder)
    expect(JSON.stringify(a4)).not.toContain(protectedNode)
    finishReview(sql,f.m.id,chain,producer,{reviews:[]},a4.ids!.candidates!)
    expect(sql.exec('SELECT visibility FROM strata_node WHERE node_id=?',protectedNode).one().visibility).toBe('pending_review')
    expect(sql.exec('SELECT visibility FROM strata_node WHERE node_id=?',safeNode).one().visibility).toBe('dropped')
  })
  const response = await f.m.post({ type: 'detachProfile', id: f.profile })
  expect(response.status).toBe(200)
  await runInDurableObject(f.m.stub, async (_,ctx) => {
    expect(boardSourcesCurrent(ctx.storage.sql,original)).toBe(false)
    const fresh = await selectBoardSources(ctx.storage.sql,bindings,f.m.id)
    expect(fresh).toEqual(emptyBoardSources(f.m.id))
  })
})

it.each(scenes)('AT07 $scenario 公开发送门禁核对归属、期限、尝试、原摘要和事项有效性', async scene => {
  const f = await fixture(scene), run = uuidv7(), task = uuidv7(), originalDigest = 'test-original-digest'
  const user = await runInDurableObject(f.m.stub, async (_, ctx) => {
    const sql=ctx.storage.sql, kv=ctx.storage.kv, now=Date.now()
    const user=String(sql.exec('SELECT user_id FROM matter_state WHERE matter_id=?',f.m.id).one().user_id)
    const guard=await selectBoardSources(sql,bindings,f.m.id)
    sql.exec(`INSERT INTO gen_task(task_id,matter_id,user_id,call_kind,purpose,status,attempt_count,max_attempts,deadline_at,input_digest,created_at,updated_at)
      VALUES(?,?,?,'A3','board_nodes','running',1,2,?,?,?,?)`,task,f.m.id,user,now+60_000,originalDigest,now,now)
    sql.exec(`INSERT INTO gen_run(run_id,task_id,attempt,model_name,prompt_version,schema_version,status,started_at)
      VALUES(?,?,1,'deepseek-flash',?,'1','running',?)`,run,task,A3_VERSION,now)
    kv.put(boardSourcesKey(run),guard)
    const allowed = () => boardRunAllowed(sql,kv,bindings,f.m.id,run,originalDigest)
    expect(await allowed()).toBe(true)
    expect(await boardRunAllowed(sql,kv,bindings,f.m.id,run,'stale-digest')).toBe(false)
    expect(await boardRunAllowed(sql,kv,bindings,uuidv7(),run,originalDigest)).toBe(false)
    sql.exec('UPDATE gen_task SET attempt_count=2 WHERE task_id=?',task)
    expect(await allowed()).toBe(false)
    sql.exec('UPDATE gen_task SET attempt_count=1,deadline_at=? WHERE task_id=?',now-1,task)
    expect(await allowed()).toBe(false)
    sql.exec('UPDATE gen_task SET deadline_at=?,user_id=? WHERE task_id=?',now+60_000,uuidv7(),task)
    expect(await allowed()).toBe(false)
    sql.exec('UPDATE gen_task SET user_id=? WHERE task_id=?',user,task)
    return user
  })
  await runInDurableObject(bindings.VISITORS.getByName(user), (_,ctx) => {
    ctx.storage.sql.exec('UPDATE matter SET deleted_at=? WHERE matter_id=?',Date.now(),f.m.id)
  })
  await runInDurableObject(f.m.stub, async (_,ctx) => {
    expect(await boardRunAllowed(ctx.storage.sql,ctx.storage.kv,bindings,f.m.id,run,originalDigest)).toBe(false)
  })
}, 15_000)
