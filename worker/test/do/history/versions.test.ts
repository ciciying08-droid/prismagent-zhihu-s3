import { configureFixture } from '../helpers/seed-lab'
import { env, exports } from 'cloudflare:workers'
import { abortAllDurableObjects, runInDurableObject } from 'cloudflare:test'
import { expect, it } from 'vitest'
import { openMatter, scenes } from '../dialogue/context-fixture'
import type { Env } from '../../../src/env'
import type { VisitorDO } from '../../../src/do/visitor'
import { uuidv7 } from '../../../src/lib/ids'
import { V2LabPlans, V2LabValues, V2LabVariables, scenarioGuides } from '@prism/shared/domain'

async function read(cookie: string, path: string) {
  const response = await exports.default.fetch('https://prism.test/api' + path, { headers: { cookie } })
  expect(response.status).toBe(200)
  return response.json() as Promise<any>
}
async function remove(cookie: string, id: string) {
  return exports.default.fetch('https://prism.test/api/commands', { method: 'POST', headers: { cookie },
    body: JSON.stringify({ requestId: uuidv7(), command: { type: 'deleteVersion', id } }) })
}

for (const scene of scenes) {
  it(scene.scenario + ' 拒存续期，同请求只生一版，保存当时的依据与下一步随版本导出', async () => {
    const f = await openMatter(scene)
    const decline = uuidv7()
    expect((await f.post({ type: 'decline' }, decline)).status).toBe(200)
    const before = (await read(f.cookie, '/workspace')).data.state
    expect(before.versions).toEqual([])
    const deadline = before.matters[0].expiresAt
    expect((await f.post({ type: 'decline' }, decline)).status).toBe(200)
    expect((await read(f.cookie, '/workspace')).data.state.matters[0].expiresAt).toBe(deadline)

    // Synthetic T07 output, including an unapproved neighbouring clue and distinct source timestamps.
    const reason = uuidv7(), candidate = uuidv7(), source = uuidv7(), evidence = uuidv7()
    await runInDurableObject(f.stub, (_, ctx) => {
      const sql = ctx.storage.sql, now = Date.now()
      for (const [id, status] of [[reason, 'accepted'], [candidate, 'candidate']]) {
        sql.exec("INSERT INTO strata_node(node_id,matter_id,layer,kind,depth,origin,text,status,created_at,updated_at) VALUES(?,?,'claim','cause','surface','ai',?,?,?,?)",
          id, f.id, scene.said, status, now, now)
      }
      sql.exec("INSERT INTO material_source(source_id,matter_id,platform,url,title,retrieved_at,fetch_status,created_at,updated_at) VALUES(?,?,'web','https://example.org/fact',?,17,'available',?,?)",
        source, f.id, scene.label, now, now)
      sql.exec("INSERT INTO evidence(evidence_id,matter_id,source_id,card_status,quote_text,created_at,updated_at) VALUES(?,?,?,'verified',?,?,?)",
        evidence, f.id, source, scene.said, now, now)
      sql.exec('INSERT INTO node_material VALUES(?,?)', reason, evidence)
    })
    const judgment = { stance: scene.route, reasons: [{ id: reason, text: scene.said }], conditions: [], confidence: '中', next: '下周确认' + scene.label }
    const save = { type: 'save', judgment }
    expect((await f.post({ type: 'save', judgment: { ...judgment, reasons: [] } })).status).toBe(422)
    expect((await f.post({ type: 'save', judgment: { ...judgment, reasons: [{ id: candidate, text: scene.said }] } })).status).toBe(422)
    const requestId = uuidv7()
    const responses = await Promise.all([f.post(save, requestId), f.post(save, requestId)])
    for (const result of responses) expect(result.status, await result.clone().text()).toBe(200)
    const [first, second] = await Promise.all(responses.map(res => res.json() as Promise<any>))
    expect(first.data).toEqual(second.data)
    expect(first.data).toMatchObject({ versionNumber: 1 })
    expect((await f.post({ type: 'editClaim', changeType: 'wording', text: '另一个命令' }, requestId, 1)).status).toBe(409)
    const beforeSave = uuidv7()
    expect((await f.post({ type: 'editClaim', changeType: 'wording', text: '修改当前题目' }, beforeSave, 1)).status).toBe(200)
    expect((await f.post(save, beforeSave)).status).toBe(409)
    expect((await f.post({ type: 'save', judgment: { ...judgment, stance: '调整' } }, requestId)).status).toBe(409)
    const edited = { ...judgment, stance: '调整', reasons: [{ id: uuidv7(), text: '我自己补写的理由' }], next: '' }
    expect((await f.post({ type: 'save', judgment: edited })).status).toBe(200)
    expect((await f.post({ type: 'decline' })).status).toBe(200)
    await abortAllDurableObjects()
    const state = (await read(f.cookie, '/workspace')).data.state
    expect(state.matters[0].draft).toBe(false)
    expect(state.versions).toHaveLength(2)
    expect(state.versions.find((v: any) => v.number === 1)).toMatchObject({ ...judgment, id: first.data.versionId,
      evidence: [{ evidenceId: evidence, sourceId: source, retrievedAt: 17, publishedAt: null, quote: scene.said }] })
    const version = (await read(f.cookie, '/me/export')).versions.find((v: any) => v.versionId === first.data.versionId)
    expect(version.nextStepConfirmedAt).toBe(version.savedAt)
    expect(JSON.parse(version.snapshotJson)).toMatchObject({
      nextStep: { text: judgment.next, conditionIds: [] }, evidence: [{ nodeIds: [reason] }],
    })
    expect((await remove(f.cookie, first.data.versionId)).status).toBe(200)
    expect((await f.post(save, requestId)).status).toBe(404)
    expect((await read(f.cookie, '/workspace')).data.state.versions).toHaveLength(1)
  })
}

it.each(['active', 'removed'] as const)('手机端带路线前缀提交未归属理由（%s）', async status => {
  const scene = scenes[0]
  const f = await openMatter(scene)
  const reason = uuidv7(), node = uuidv7(), now = Date.now()
  await runInDurableObject(f.stub, (_, ctx) => {
    const sql = ctx.storage.sql
    sql.exec(`INSERT INTO strata_node(node_id,matter_id,layer,kind,depth,origin,text,status,visibility,created_at,updated_at)
      VALUES(?,?,'claim','cause','surface','user',?,'candidate','visible',?,?)`, node, f.id, scene.said, now, now)
    sql.exec(`INSERT INTO lab_reason(reason_id,matter_id,route_id,suggested_route_id,node_id,text,origin,status,sort_order,created_at,updated_at,removed_at)
      VALUES(?,?,NULL,NULL,?,?,'user',?,0,?,?,?)`, reason, f.id, node, scene.said, status, now, now, status === 'removed' ? now : null)
  })
  const reasons = [{ id: `${uuidv7()}/${reason}`, text: `${scene.route}：${scene.said}` }]
  const judgment = { stance: scene.route, reasons, conditions: [], confidence: '', next: '' }
  const response = await f.post({ type: 'save', judgment })
  if (status === 'removed') {
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ error: { details: { reason: 'reason_not_approved' } } })
    expect((await read(f.cookie, '/workspace')).data.state.versions).toEqual([])
  } else {
    expect(response.status, await response.clone().text()).toBe(200)
    expect((await read(f.cookie, '/workspace')).data.state.versions[0]).toMatchObject({ reasons, clues: [{ id: node }] })
  }
})

it.each(scenes)('$scenario 乱序保存通知按工作区序号同步草稿标记，手填和试做下一步分别溯源', async scene => {
  const f = await openMatter(scene)
  const userId = await runInDurableObject(f.stub, (_,ctx) => String(ctx.storage.sql.exec('SELECT user_id FROM matter_state').one().user_id))
  const owner = ((env as unknown as Env).VISITORS as DurableObjectNamespace<VisitorDO>).getByName(userId)
  const condition = uuidv7(), trial = uuidv7(), now = Date.now()
  const next = '去实地核对' + scene.label
  await runInDurableObject(f.stub, (_,ctx) => {
    ctx.storage.sql.exec(`INSERT INTO lab_condition(condition_id,matter_id,label,value_a,value_b,origin,in_lab,sort_order,verified_value,created_at,updated_at)
      VALUES(?,?,?,'成立','不成立','direct',1,0,1,?,?)`, condition, f.id, scene.label, now, now)
    ctx.storage.sql.exec(`INSERT INTO strata_node(node_id,matter_id,depth,origin,kind,text,status,condition_id,created_at,updated_at)
      VALUES(?,?,'middle','ai','trial',?,'accepted',?,?,?)`, trial, f.id, next, condition, now, now)
  })
  const judgment = { stance: scene.route, reasons: [{ id: uuidv7(), text: scene.said }],
    conditions: [{ id: condition, text: scene.label }], confidence: '', next }
  const save = await f.post({ type: 'save', judgment })
  expect(save.status, await save.clone().text()).toBe(200)
  const first = (await save.json() as any).data
  const frozen = (await read(f.cookie, '/me/export')).versions[0]
  expect(JSON.parse(frozen.snapshotJson)).toMatchObject({
    nextStep: { text: next, conditionIds: [condition] }, conditions: [{ id: condition, verifiedValue: 1 }] })
  expect((await remove(f.cookie, first.versionId)).status).toBe(200)
  const followup = await f.post({ type: 'save', judgment: { ...judgment, next: '手工填写新的下一步' } })
  expect(followup.status).toBe(200)
  const newer = (await read(f.cookie, '/me/export')).versions[0]
  expect(JSON.parse(newer.snapshotJson).nextStep.conditionIds).toEqual([])
  const jobs = await runInDurableObject(owner, (_,ctx) => ctx.storage.sql.exec(
    "SELECT payload_json FROM cross_store_job WHERE kind='sync_save_state' ORDER BY json_extract(payload_json,'$.saveStateSeq') DESC").toArray()
    .map(row => JSON.parse(String(row.payload_json))))
  expect(jobs.map(j => j.isSaved)).toEqual([true,false,true])
  for (const payload of jobs) {
    const delivered = await f.stub.fetch('https://matter/save-state', { method: 'POST', body: JSON.stringify(payload) })
    expect(delivered.status).toBe(200)
  }
  expect((await f.snapshot()).draft).toBe(false)
  await abortAllDurableObjects()
  expect((await f.snapshot()).draft).toBe(false)
})

it.each(scenes)('$scenario 旧快照正文含已撤引用而关联行缺失时，新版不复制已撤来源', async scene => {
  const f = await openMatter(scene)
  const pin = uuidv7(), ref = uuidv7()
  await runInDurableObject(f.stub, (_,ctx) => {
    const sql = ctx.storage.sql, now = Date.now()
    sql.exec(`INSERT INTO history_reference(reference_id,matter_id,judgment_id,version_id,authorization_id,label,status,referenced_at,revoked_at)
      VALUES(?,?,?,?,?,'历史判断','revoked',?,?)`, ref, f.id, uuidv7(), uuidv7(), uuidv7(), now, now)
    sql.exec(`INSERT INTO scenario_snapshot(snapshot_id,matter_id,kind,name,snapshot_schema_version,snapshot_json,created_at,updated_at)
      VALUES(?,?,'saved','旧情景',1,?,?,?)`, pin, f.id,
      JSON.stringify({ id: pin, values: {}, conditions: [], results: [], refs: [ref] }), now, now)
  })
  const save = await f.post({ type: 'save', judgment: { stance: scene.route, reasons: [{ id: uuidv7(), text: scene.said }],
    next: '', confidence: '', conditions: [] } })
  expect(save.status).toBe(200)
  const state = (await read(f.cookie, '/workspace')).data.state
  expect(state.versions[0].pins).toEqual([])
  expect((await f.snapshot()).pins).toHaveLength(1)
})

it.each(scenes)('$scenario 保存判断允许草稿同步先到，拒绝已经变化的实验', async scene => {
  const f = await openMatter(scene)
  const routes = [{ id:'a', text:scene.route }, { id:'b', text:'对照方案' }]
  const conditions = [{ id:'c', label:scene.label, values:['成立','不成立'], verified:null }]
  expect((await configureFixture(f,{routes,conditions})).status).toBe(200)
  const matter = await f.snapshot()
  const guide = scenarioGuides[scene.scenario]
  const variables = V2LabVariables(matter,guide)
  const values = V2LabValues(matter,variables)
  const experiment = {seq:matter.seq,matter:f.id,pin:null,
    snapshot:{routes:matter.routes,variables,values,results:V2LabPlans(matter,guide,variables,values)}}
  const save = {type:'save',judgment:{stance:scene.route,reasons:[{id:'user-entry',text:scene.said}],
    conditions:[],confidence:'',next:'',uncertainty:scene.said,experiment}}

  // The directory mirror may deliver this after the form reads its snapshot.
  expect((await f.stub.fetch('https://matter/save-state',{method:'POST',
    body:JSON.stringify({isSaved:false,saveStateSeq:1})})).status).toBe(200)
  const accepted = await f.post(save)
  expect(accepted.status,await accepted.clone().text()).toBe(200)
  const history = (await read(f.cookie,'/workspace')).data.state.versions
  expect(history[0]).toMatchObject({uncertainty:scene.said,experiment})
  expect((await f.post({type:'labValue',id:matter.conditions[0].id,value:1})).status).toBe(200)
  expect((await f.post(save)).status).toBe(409)
  expect((await read(f.cookie,'/workspace')).data.state.versions).toHaveLength(1)
})
