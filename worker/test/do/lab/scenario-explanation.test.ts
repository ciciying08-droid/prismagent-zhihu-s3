import { configureFixture } from '../helpers/seed-lab'
import { env } from 'cloudflare:workers'
import { abortAllDurableObjects, runInDurableObject } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { completionFrames, fakeCompletion, sampleOutput } from '../../../src/ai/fake'
import { explanationSpec } from '../../../src/modules/b5/explanation'
import { saveScenario } from '../../../src/modules/b5/scenario'
import type { Env } from '../../../src/env'
import type { MatterDO } from '../../../src/do/matter'
import { uuidv7 } from '../../../src/lib/ids'
import { accepted, openMatter, scenes } from '../dialogue/context-fixture'

vi.mock('../../../src/ai/fake', { spy: true })
afterEach(() => vi.restoreAllMocks())
const bindings = env as unknown as Env

async function referencedLab(scene: typeof scenes[number]) {
  const f = await openMatter(scene)
  const config = { type: 'configure', routes: [{ id: 'a', text: scene.route }, { id: 'b', text: '另一条路' }],
    conditions: [scene.label, '其他前提'].map(label => ({ id: label, label, values: ['原先假设', '新核实值'], verified: null })) }
  await accepted(await configureFixture(f, config))
  const state = await f.snapshot()
  const ref = uuidv7(), auth = uuidv7(), judgment = uuidv7(), version = uuidv7()
  const userId = await runInDurableObject(f.stub, (_, ctx) => {
    const sql = ctx.storage.sql
    for (const id of [ref, uuidv7()]) sql.exec(`INSERT INTO history_reference(reference_id,matter_id,judgment_id,version_id,
      authorization_id,label,scope_json,status,referenced_at) VALUES(?,?,?,?,?,'历史',?,'active',?)`, id, f.id, judgment,
      id === ref ? version : uuidv7(), auth, JSON.stringify({conditions:[{id:'original',text:'历史已授权条件'}]}),Date.now())
    sql.exec('UPDATE lab_condition SET reference_id=? WHERE condition_id=?', ref, state.conditions[0].id)
    sql.exec(`INSERT INTO strata_node(node_id,matter_id,depth,kind,origin,text,status,condition_id,created_at,updated_at)
      VALUES(?,?,'middle','cause','ai',?,'accepted',?,?,?)`,uuidv7(),f.id,scene.label,state.conditions[0].id,Date.now(),Date.now())
    return String(sql.exec('SELECT user_id FROM matter_state').one().user_id)
  })
  const owner = bindings.VISITORS.getByName(userId)
  await runInDurableObject(owner, (_, ctx) => {
    const sql = ctx.storage.sql, now = Date.now()
    sql.exec(`INSERT INTO judgment_record(judgment_id,user_id,matter_id,title,last_version_number,created_at,updated_at)
      VALUES(?,?,?,'原判断',1,?,?)`, judgment,userId,f.id,now,now)
    sql.exec(`INSERT INTO judgment_version(version_id,judgment_id,user_id,matter_id,version_number,title,stance_text,
      snapshot_schema_version,snapshot_json,saved_at) VALUES(?,?,?,?,1,'原判断','核实',1,'{}',?)`,version,judgment,userId,f.id,now)
    sql.exec(`INSERT INTO authorization_record(authorization_id,user_id,purpose,judgment_id,version_id,matter_id,scope_json,
      status,authorized_at,created_at) VALUES(?,?,'exploration_context',?,?,?,?,'authorized',?,?)`,auth,userId,judgment,version,f.id,
      JSON.stringify({conditions:true,reasons:false}),now,now)
  })
  return { f, state, ref, userId, owner, auth }
}

it.each(scenes)('AT08 $scenario 有权快照继承来源；访客先撤权即禁止重算和发送，重放仍读原回执', async scene => {
  const { f, state, ref, owner, auth, userId } = await referencedLab(scene)
  const request = { type: 'labSaveScenario', name: '首次冻结' }
  const first = await accepted(await f.post(request))
  await f.wait(first.data.taskId)
  const [original] = (await f.snapshot()).pins
  expect(original.refs).toEqual([ref])
  const [condition,other] = state.conditions
  await accepted(await f.post({ type: 'correct', condition: condition.id, value: 1 }, undefined, condition.revision))
  await accepted(await f.post({ type: 'labValue', id: other.id, value: 1 }))
  const rid = uuidv7(), derived = { ...request, name: '按旧假设', base: original.id }
  const saved = await accepted(await f.post(derived, rid))
  await f.wait(saved.data.taskId)
  const pins = (await f.snapshot()).pins
  expect(pins[1]).toMatchObject({ base: original.id, refs:[ref], values:{[other.id]:0,[condition.id]:1} })
  const status = await runInDurableObject(f.stub, (_,ctx) => ctx.storage.sql.exec(
    'SELECT explanation_status FROM scenario_snapshot ORDER BY created_at').toArray())
  expect(status.map(s => s.explanation_status)).toEqual(['ready','ready'])

  const otherMatter = await openMatter(scene, f.cookie)
  expect((await otherMatter.post(derived)).status).toBe(404)
  // Stop between the durable command commit and the alarm, as if this owner were evicted.
  const deferred = await runInDurableObject(f.stub, (_,ctx) => ctx.storage.transactionSync(() => {
    const result = saveScenario({ sql:ctx.storage.sql,userId,scopeId:f.id,matterId:f.id,requestId:uuidv7(),now:Date.now(),
      command:{...derived,name:'执行前撤权'} }, true)
    if (scene.scenario === 'research') {
      // Previous invalid submission is sealed. The alarm must recheck authorization for its retry.
      const now = Date.now()
      ctx.storage.sql.exec('UPDATE gen_task SET attempt_count=1 WHERE task_id=?',String(result.data.taskId))
      ctx.storage.sql.exec(`INSERT INTO gen_run(run_id,task_id,attempt,model_name,prompt_version,schema_version,
        status,error_code,started_at,completed_at,runtime_purged_at)
        VALUES(?,?,1,'deepseek-flash','A5.v2','1','failed','MODEL_OUTPUT_INVALID',?,?,?)`,
        uuidv7(),String(result.data.taskId),now,now,now)
    }
    return String(result.data.taskId)
  }))
  await runInDurableObject(owner, (_,ctx) => ctx.storage.sql.exec("UPDATE authorization_record SET status='revoked',revoked_at=? WHERE authorization_id=?",
    Date.now(),auth).toArray())
  const denied = await f.post(derived)
  expect(denied.status).toBe(422)
  expect(await denied.json()).toMatchObject({ error:{details:{reason:'reference_revoked'}} })
  expect((await accepted(await f.post(derived,rid))).data).toEqual(saved.data)
  vi.mocked(fakeCompletion).mockClear()
  await abortAllDurableObjects()
  const matter = (bindings.MATTERS as DurableObjectNamespace<MatterDO>).getByName(f.id)
  await runInDurableObject(matter, instance => instance.alarm())
  await expect.poll(() => runInDurableObject(matter, (_,ctx) => ctx.storage.sql.exec(
    'SELECT explanation_status FROM scenario_snapshot WHERE explanation_task_id=?',deferred).one().explanation_status)).toBe('fallback')
  expect(vi.mocked(fakeCompletion).mock.calls.filter(([s]) => s.kind === 'A5')).toHaveLength(0)
  await runInDurableObject(matter, (_,ctx) => {
    const sql = ctx.storage.sql
    expect(sql.exec("SELECT COUNT(*) n FROM gen_task WHERE call_kind='A5'").one().n).toBe(3)
    const task = sql.exec('SELECT target_id,error_code,attempt_count FROM gen_task WHERE task_id=?',deferred).one()
    expect(task).toMatchObject({error_code:'RULE_VIOLATION',attempt_count:scene.scenario === 'research' ? 2 : 1})
    expect(explanationSpec(sql,f.id,String(task.target_id),uuidv7(),false).state).toEqual({})
  })
  expect((await f.snapshot()).pins[0]).toEqual(original)
  // An AI node edited by fact correction can survive removal of the referenced condition.
  const revoke = await matter.fetch(new Request('https://matter/revoke-reference', {
    method:'POST', body:JSON.stringify({referenceId:ref}),
  }))
  expect(revoke.status).toBe(200)
  const revoked = await f.snapshot()
  expect(revoked.references.some(r => r.id === ref)).toBe(false)
  expect(revoked.facts[condition.id]).toBeUndefined()
  expect(revoked.clues[0].status).toBe('已认可')
  expect(revoked.clues[0].condition).toBeUndefined()
  expect(revoked.pins[0]).toEqual(original)
})

it.each(scenes)('AT08 $scenario 非法 A5 重试后降级，模板解释保存在原快照', async scene => {
  const { f } = await referencedLab(scene)
  vi.mocked(fakeCompletion).mockImplementation(spec => completionFrames(spec, { ...sampleOutput(spec), text:scene.scenario === 'career' ? '推荐这条路。' : '' }))
  const result = await accepted(await f.post({type:'labSaveScenario',name:'不确定性'}))
  await f.wait(result.data.taskId)
  const calls = vi.mocked(fakeCompletion).mock.calls.filter(([spec]) => spec.kind === 'A5')
  expect(calls).toHaveLength(2)
  expect(calls[0][0].state).toEqual(calls[1][0].state)
  expect(calls[1][0].task).toContain(scene.scenario === 'career' ? '否定句里也不要用' : 'text 必须包含解释。')
  const pin = (await f.snapshot()).pins[0]
  expect(pin.explanation).toContain('按你确认的条件计算')
  await runInDurableObject(f.stub, (_,ctx) => {
    const sql = ctx.storage.sql
    expect(sql.exec('SELECT attempt_count,error_code FROM gen_task WHERE task_id=?', result.data.taskId).one())
      .toMatchObject({attempt_count:2,error_code:'MODEL_OUTPUT_INVALID'})
    const row = sql.exec('SELECT explanation_status,explanation_json FROM scenario_snapshot WHERE snapshot_id=?',pin.id).one()
    expect(row.explanation_status).toBe('fallback')
    expect(JSON.parse(String(row.explanation_json))).toMatchObject({text:pin.explanation,history_hint:false,cited_ids:[]})
  })
})
