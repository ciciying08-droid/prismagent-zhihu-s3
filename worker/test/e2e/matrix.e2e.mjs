import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { backend, observations, request, scenarios, target, readLabSelection } from './lib.mjs'
import { confirmedCommand, collectCommands, commandSequence, startFor, addedRecord, checkConfiguration, checkCorrection, checkReference, checkExploration, checkWeekWrites, checkBlindEdits, explorationReasons, checkDraftSave } from './receipts.mjs'

const eq = assert.deepEqual
const skip = tasks => backend ? {} : { skip:'待 '+tasks }
const id = value => assert.ok(typeof value === 'string' && value.trim(), '缺少稳定 ID')
const nonempty = list => { assert.ok(Array.isArray(list) && list.length > 0); return list }
const ids = list => { list.forEach(id); eq(new Set(list).size,list.length); return [...list].sort() }
function cookie(response) {
  const lines = response.headers.getSetCookie().filter(v => v.startsWith('prism_session='))
  eq(lines.length,1)
  const [value,...attrs] = lines[0].split(';').map(s=>s.trim())
  assert.ok(value.length > 'prism_session='.length)
  for (const attr of ['HttpOnly','Secure','SameSite=Lax','Path=/api']) eq(attrs.filter(a=>a.split('=')[0]===attr.split('=')[0]),[attr])
  const age = attrs.filter(a=>a.startsWith('Max-Age='))
  if (age.length) eq(age,['Max-Age=2592000'])
  else eq(Date.parse(attrs.find(a=>a.startsWith('Expires='))?.slice(8))-Date.parse(response.headers.get('date')),2592000000)
}
const entries = [
  ['session','/api/session',{method:'POST'},(r,b)=>{ assert.ok(r.ok,'session HTTP '+r.status); eq(b.ok,true); id(b.traceId); cookie(r) }],
  ['workspace','/api/workspace',{},(r,b)=>{ eq(r.status,401); eq(b.error.code,'UNAUTHENTICATED'); id(b.traceId) }],
  ['admin','/api/admin/metrics',{},(r,b)=>{ eq(r.status,401); eq(r.headers.get('cache-control'),'no-store'); eq(b.error.code,'UNAUTHENTICATED') }],
]
for (const [key,path,init,check] of entries) test('HTTP '+key,skip('T04a、T05'),async()=>{
  const { response,text } = await request(path,init)
  check(response,JSON.parse(text))
})

test('HTTP 退化响应：少一天的会话和混合缓存指令分别报红',()=>{
  const headers = { 'set-cookie':'prism_session=test; HttpOnly; Secure; Path=/api; SameSite=Lax; Max-Age=' }
  const session = days => new Response(null,{headers:{'set-cookie':headers['set-cookie']+days*86400}})
  const admin = cache => new Response(null,{status:401,headers:{'cache-control':cache}})
  cookie(session(30))
  assert.throws(()=>cookie(session(29)),{code:'ERR_ASSERTION'})
  entries[2][3](admin('no-store'),{error:{code:'UNAUTHENTICATED'}})
  assert.throws(()=>entries[2][3](admin('private, no-store'),{}),{code:'ERR_ASSERTION'})
})
test('在线写命令证据须有成功的 JSON 信封', async () => {
  const check = (type, body, command = { type: 'start' }, requestId = 'write-01', matterId) => confirmedCommand({
    url: () => 'https://fixture.invalid/api/' + (command.type === 'start' ? '' : 'matters/m1/') + 'commands',
    postDataJSON: () => ({ requestId, command, matterId }),
    response: async () => ({ ok: () => true, headers: () => ({'content-type':type}), json: () => JSON.parse(body) }),
  })
  const valid = JSON.stringify({ok:true, traceId:'fixture', data:{created:'m1'}})
  eq((await check('application/json; charset=utf-8', valid)).created, 'm1')
  for (const [type, body] of [['text/html','<html>'], ['application/json','<html>'],
    ['application/json','{"ok":true}'], ['application/json','{"ok":false,"traceId":"fixture"}']]) {
    eq(await check(type, body), undefined)
  }
  const receipt = data => JSON.stringify({ ok: true, data, traceId: 'fixture' })
  eq(await check('application/json', receipt({})), undefined)
  eq(await check('application/json', receipt({versionId:'v1'}), {type:'save'}), undefined)
  const saved = await check('application/json', receipt({versionId:'v1',versionNumber:1}), {type:'save'})
  eq([saved.requestId,saved.target,saved.versionId,saved.versionNumber], ['write-01','m1','v1',1])
  eq(await check('application/json', valid, {type:'start'}, ''), undefined)
  eq(await check('application/json', receipt({}), {type:'labValue'}, 'write-02', 'other'), undefined)
})

test('冻结路径逐笔核对周数、盲点标注与新增版本', async () => {
  const matter = 'fixture-matter'
  async function write(requestId, command, data = {}, target = matter) {
    return confirmedCommand({
      url: () => 'https://fixture.invalid/api/' + (target ? 'matters/' + target + '/' : '') + 'commands',
      postDataJSON: () => ({ requestId, command, matterId: target ?? undefined }),
      response: async () => ({ ok: () => true, headers: () => ({ 'content-type':'application/json' }),
        json: async () => ({ ok:true, traceId:'fixture', data }) }),
    })
  }
  const edits = [{id:'collect',value:3},{id:'analysis',value:3},{id:'write',value:2},{id:'write',value:3},{id:'write',value:null}]
  const weeks = await Promise.all(edits.map((edit, i) => write('week-' + i, { type:'labValue', ...edit })))
  const checkWeeks = rows => checkWeekWrites(commandSequence(rows), matter, edits)
  checkWeeks(weeks)
  assert.throws(() => checkWeeks([weeks[0]]), /labValue/)
  for (let i = 0; i < weeks.length; i++) {
    assert.throws(() => checkWeeks(weeks.filter((_, n) => n !== i)), /labValue/)
  }
  for (const wrong of [await write('week-2',{type:'labValue',id:'analysis',value:2}),
    await write('week-2',{type:'labValue',id:'write',value:0}),
    await write('week-2',{type:'labValue',...edits[2]}, {}, 'other')]) {
    assert.throws(() => checkWeeks(weeks.with(2, wrong)), /labValue/)
  }

  const accept = await write('clue-1',{type:'clue',op:'accept',id:'a'})
  const mark = await write('mark-1',{type:'geoAnnotate',key:'3:a',status:'已认可'})
  const note = await write('note-1',{type:'geoAnnotate',key:'3:a',notes:['旧补充','本次补充']})
  const remove = await write('clue-2',{type:'clue',op:'remove',id:'b'})
  const checkBlind = added => checkBlindEdits(commandSequence([accept, mark, added, remove]), matter, 'a', 'b', '本次补充')
  checkBlind(note)
  for (const wrong of [mark, { ...note, requestId:mark.requestId },
    await write('note-1',{type:'geoAnnotate',key:'3:b',notes:['本次补充']}),
    await write('note-1',{type:'geoAnnotate',key:'3:a',notes:['另一条']})]) {
    assert.throws(() => checkBlind(wrong), /geoAnnotate/)
  }

  const decline = await write('decline-1',{type:'decline'})
  const open = await write('open-1',{type:'openDraft',id:matter},{},null)
  const judgment = { stance:'保持', reasons:[{id:'a',text:'理由'}], conditions:[], confidence:'中', next:'' }
  const version = { ...judgment, matter, number:2, id:'new-version' }
  const save = (versionId, payload = judgment, versionNumber = 2) => write('save-1',{type:'save', judgment:payload},{versionId,versionNumber})
  const clues = [{ id:'b',text:'理由',status:'候选' },{ id:'a',text:'理由',status:'已认可' }]
  const snapshot = { clues, known:{} }
  const expected = explorationReasons(snapshot, 'a', ['理由'])
  eq(expected, judgment.reasons)
  assert.throws(() => explorationReasons(snapshot,'b',['理由']), /刚认可的节点/)
  const checkSave = (saved, landed = version) => checkDraftSave(commandSequence([decline,open,saved]), matter, 'new-version', landed, expected)
  const peer = { ...judgment, reasons:[{id:'b',text:'理由'}] }
  for (const payload of [peer,judgment]) {
    const receipt = await save(version.id, payload)
    assert.throws(() => checkSave(receipt, {...version, reasons:peer.reasons}), /新增版本的理由/)
  }
  checkSave(await save('new-version'))
  const old = await save('existing-version')
  assert.throws(() => checkSave(old), /save/)
  for (const wrong of [await save(version.id, {...judgment, reasons:[{id:'b',text:'理由'}]}), await save(version.id, judgment, 1)]) {
    assert.throws(() => checkSave(wrong), /save/)
  }
})

test('配置回执使用所建事项的候选，即使场景模板同名异 ID', async () => {
  const matterId = 'new-matter'
  const routes = [{id:'route',text:'方案'}]
  const conditions = [{id:'condition',label:'条件',values:['有','无'],verified:null}]
  const scenario = { id:'career', routes:['方案'], conditions:['条件'] }
  const template = { routes:[{...routes[0],id:'template-route'}], conditions:[{...conditions[0],id:'template-condition'}] }
  const page = { evaluate: async (_, args) => args?.id === matterId
    ? { type:'snapshot', matter:{id:matterId, routeLedger:[{id:'route',label:'方案',status:'candidate'}],labCandidates:[{id:"condition",kind:"condition",text:"条件",valueA:"有",valueB:"无"}]} }
    : { scenarios:{career:template} } }
  const selection = await readLabSelection(page, matterId, scenario)
  eq(selection, {routes,conditions})
  const config = {type:'configure',routeIds:routes.map(r=>r.id),conditionIds:conditions.map(c=>c.id)}
  const check = command => checkConfiguration(commandSequence([{command,target:matterId,requestId:'test'}]),
    matterId,selection.routes,selection.conditions)
  check(config)
  for (const fields of [{routeIds:template.routes.map(r=>r.id)},{conditionIds:template.conditions.map(c=>c.id)}]) {
    assert.throws(()=>check({...config,...fields}),/configure/)
  }
})

test('冻结开关拼错或只传取证文件须在开发测试之前退出', () => {
  for (const input of [{PRISM_E2E_BACKEND:'true'}, {PRISM_E2E_BACKEND:'0',PRISM_E2E_EVIDENCE:'missing'}]) {
    const probe = spawnSync(process.execPath, ['--input-type=module','-e',"await import('./lib.mjs')"], {
      cwd: import.meta.dirname, env: { PATH:process.env.PATH, ...input }, encoding:'utf8', timeout:5000,
    })
    eq(probe.status,1)
    assert.match(probe.stderr,/PRISM_E2E_BACKEND/)
  }
})

test('本地运行目标必须回传本次挑战且两个上游均为 fake', () => {
  const probe = `globalThis.fetch = async input => {
    const url = new URL(input)
    if (url.origin !== 'http://127.0.0.1:12345' || url.pathname !== '/.well-known/prism-e2e') throw Error('unexpected request')
    const [model, sources, stale] = process.argv.slice(1)
    return Response.json({ MODEL_MODE:model, ZHIHU_MODE:sources, nonce: stale || url.searchParams.get('nonce') })
  }
  await import('./lib.mjs')`
  for (const [args, expected] of [[['fake','fake'],0], [['live','fake'],1], [['fake','live'],1], [['fake','fake','stale'],1]]) {
    const child = spawnSync(process.execPath, ['--input-type=module','-e',probe,...args], {
      cwd: import.meta.dirname, env: { PATH:process.env.PATH, PRISM_E2E_URL:'http://127.0.0.1:12345/' }, encoding:'utf8', timeout:5000,
    })
    eq(child.status,expected)
    if (expected) assert.match(child.stderr,/本地运行目标未确认双 fake/)
  }
})

function draftExpiry(d, original) {
  const week = 7 * 86400000
  assert.ok([d.declinedAt, d.openedAt, original].every(Number.isSafeInteger))
  eq(original, d.declinedAt + week)
  eq(d.afterGet, original)
  assert.ok(d.openedAt > d.declinedAt && d.openedAt < original)
  eq(d.afterOpen, d.openedAt + week)
}
function restore(data, allow) {
  eq(data.beforeIsolation,[200,200],'隔离前原身份可读可订'); id(data.jobId)
  const points = nonempty(data.points)
  eq(ids(points.map(p=>p.object)),ids(nonempty(data.relatedObjects)))
  assert.ok(points.length >= 2)
  for (const p of points) { id(p.bookmark); assert.ok([p.actual,p.deleted,p.revoked].every(Number.isSafeInteger)) }
  eq(points.every(p=>p.actual>Math.max(p.deleted,p.revoked) ||
    (p.actual===Math.max(p.deleted,p.revoked) && p.afterBoundaryInOrder===true)),allow)
  for (const probe of [data.fullDelete,...(allow ? [] : [data.oldIdentity])]) {
    for (const status of [probe.read,probe.watch]) assert.ok(Number.isInteger(status) && status>=400 && status<=599)
    eq(probe.visibleIds,[])
  }
  id(data.controlId); eq(ids(data.controlRead),[data.controlId])
  if (allow) {
    eq([data.oldIdentity.read,data.oldIdentity.watch],[200,200])
    eq(ids(data.oldIdentity.visibleIds),ids(nonempty(data.retainedIds)))
    nonempty(data.forbiddenIds).forEach(key=>assert.ok(!data.oldIdentity.visibleIds.includes(key)))
    eq(data.oldIdentity.contentHash,data.retainedHash); assert.match(data.retainedHash,/^[a-f0-9]{64}$/)
    eq(data.revokedHits,0)
  }
}
const cases = [
  ['isolation','T04a/b、T09、T10',d=>{ eq(d.own,[200,200]); eq(d.cross,[404,404,404,404]); eq(ids(d.exportB),ids(nonempty(d.ownedB))); id(d.privateA); assert.ok(!d.exportB.includes(d.privateA)) },{own:[200,200],cross:[200,404,404,404]}],
  ['idempotency','T04a/b、T09',d=>{ id(d.first.id); eq(d.replay,d.first); eq(d.versionDelta,1); eq(d.changed,[409,'IDEMPOTENCY_CONFLICT']); eq(d.finalDraft,true) },{first:{id:'a'},replay:{id:'b'}}],
  ['revision','T02、T04a、T07/08、T10',d=>{ eq([...d.statuses].sort(),[200,409]); eq(d.code,'REVISION_CONFLICT'); eq(d.current,d.before+1); eq(d.confirmedStatus,200) },{statuses:[200,200]}],
  ['sse','T03、T04a/b、T07、T10、T12',d=>{ eq(ids(d.resumedNodes),ids(nonempty(d.continuousNodes))); nonempty(d.resumedSeq).forEach((v,i)=>eq(v,d.cursor+i+1)); eq(d.headerSeq,d.resumedSeq); eq(d.outside,['snapshot','snapshot']); eq(d.deleted,['gone',404]) },{resumedNodes:['a'],continuousNodes:['a','b']}],
  ['revoke','T03、T04a/b、T08/09',d=>{ assert.ok(d.beforeHits>0); eq(d.afterHits,0); eq(d.unauthorized,[422,'not_authorized']); eq(d.replayedNotes,[]) },{beforeHits:1,afterHits:1}],
  ['export-delete','T03–T05、T09–T11',d=>{ eq(d.format,'PrismAgent.export'); eq(d.schemaVersion,1); eq(d.oldCookie,[401,401]); eq(d.reconstructedHits,0); eq(ids(d.remaining),ids(nonempty(d.controlIds))) },{format:'PrismAgent.export',schemaVersion:1,oldCookie:[200,200]}],
  ['expiry','T04a/b',d=>{ draftExpiry(d,d.original); eq(d.expired,['gone',404]) },{declinedAt:0,openedAt:6*86400000,original:7*86400000,afterGet:7*86400000,afterOpen:7*86400000+1,expired:['gone',404]}],
  ['budget','T03、T05、T12',d=>{ eq(d.sent,[1,0,4,3]); eq(d.settledMicroCny,9982000); eq(d.reservedMicroCny,0); eq(d.replaySends,0) },{sent:[2,0,4,3]}],
  ['admin','T04a、T05、T12',d=>{ eq(d.badAuth,[401,401,401]); eq(d.days,[200,200,400,400,400]); eq(d.rateLimited,429); eq(d.readbacks,['replay','live']); eq(d.cache,'no-store') },{badAuth:[200,401,401]}],
  ['replay','T02–T07、T10–T12',d=>{ eq(d.firstModes,['live','replay']); eq(d.demonstration,[false,true]); eq(d.invalid,[400,400,400]); eq(d.clientSpecifiedModelModeStatus,400); eq(d.replaySends,0) },{firstModes:['replay','replay']}],
  ['parallel','T03、T04a、T07、T10',d=>{ eq(d.beforeA4,[]); eq(d.relations,['支持','反驳']); eq(ids(d.restartedNodes),ids(nonempty(d.normalNodes))) },{beforeA4:['early']}],
  ...[false,true].map((allow,i)=>['restore-'+(i+1),'T03、T04a/b、T05、T09、T12 预览 PITR',d=>restore(d,allow),{
    beforeIsolation:[200,200],jobId:'synthetic',points:[{object:'V',bookmark:'V1',actual:allow?2:0,deleted:1,revoked:1},{object:'M',bookmark:'M2',actual:2,deleted:1,revoked:1}],
    relatedObjects:['V','M'],fullDelete:{read:401,watch:401,visibleIds:[]}, oldIdentity:{read:allow?403:200,watch:allow?403:200,visibleIds:[]},
    controlId:'B',controlRead:['B'],
  }]),
]
for (const s of scenarios) {
  const pathCases = [
    ['01','T03、T04a、T05、T08、T10',d=>{ eq(d.attemptDelta,[0,0]); eq(d.candidates,s.conditions); eq(d.routeCandidates,s.routes); id(d.matterId); eq(d.resumedId,d.matterId); assert.ok(Number.isSafeInteger(d.snapshotSeq)); eq(d.resumedSeq,d.snapshotSeq) },{attemptDelta:[0,0],candidates:s.conditions,routeCandidates:scenarios.find(other=>other!==s).routes,matterId:'m',resumedId:'m',snapshotSeq:5,resumedSeq:5}],
    ['02','T02、T03、T08、T10',d=>{ eq(d.savedValue,s.positive); eq(d.currentValue,s.negative); eq(d.stale,[true,false]); assert.ok(Number.isSafeInteger(d.latestRevision)); eq(d.undoRevision,d.latestRevision); eq(d.afterUndo,s.positive) },{savedValue:s.negative}],
    ['07','T03、T04a、T07、T09',d=>{ eq(d.beforeA4,[]); eq(d.layers,5); eq(d.judgmentVersionDelta,0); eq(d.pins,[]) },{beforeA4:['early']}],
    ['08','T04a/b、T09',d=>{ eq(d.declineDelta,0); draftExpiry(d,d.expiresAt); id(d.versionId); eq(d.versionDelta,1); eq(d.pins,[]) },{declineDelta:1}],
    ['04','T04a、T06、T08–T10',d=>{ eq(d.afterRevoke,[422,'reference_revoked']); eq(d.oldCursorFirst,'snapshot'); eq(d.revokedHits,0); eq(d.carriedCopies,1); id(d.sourceVersionId) },{afterRevoke:[200,'']}],
  ]
  for (const [n,...rest] of pathCases) cases.push([s.id+'-'+n,...rest])
}
for (const [key,tasks,check,degraded] of cases) {
  test('退化观测 '+key,()=>assert.throws(()=>check(degraded),{code:'ERR_ASSERTION'}))
  test('后端 '+key,skip(tasks),()=>{
    eq(observations.target,target,'缺少本目标的取证记录：'+key+' / '+tasks)
    const row = observations.cases?.[key]
    assert.ok(row,'缺少逐项观测：'+key+' / '+tasks)
    id(row.traceId); id(row.runId)
    if (key.startsWith('restore-')) eq(target,'https://preview.prismagent.pages.dev/','PITR 需要预览对象的实际恢复记录')
    check(row)
  })
}

test('冻结回执逐项绑定所选条件、更正、引用及本轮问答', () => {
  const matter = 'm1'
  function sequence(commands) {
    return commandSequence(commands.map((command, i) => ({
      target:command.type === 'start' ? null : matter, requestId:'req-' + i, command, created:matter,
    })))
  }
  // Keep the matter, command sequence and every other parameter the same.
  function rejectsChanges(commands, check, mutations) {
    check(sequence(commands))
    for (const [i, fields] of mutations) {
      const wrong = commands.with(i, { ...commands[i], ...fields })
      assert.throws(() => check(sequence(wrong)), new RegExp(commands[i].type))
    }
  }
  const condition = 'mentor', value = 1, question = '为什么这样算？'
  const existing = { id:'previous', condition, value, undone:false }
  const result = { ...existing, id:'new-correction' }
  const correction = addedRecord([existing], [existing, result, {...result,id:'peer',condition:'fields'}], {condition,value,undone:false})
  eq(correction, result.id)
  assert.throws(() => addedRecord([existing], [existing], {condition,value,undone:false}))
  rejectsChanges([{type:'correct',condition,value},{type:'assist',mode:'ask',place:'lab',text:question},{type:'undo',id:correction}],
    next => checkCorrection(next,matter,condition,value,question,correction),
    [[0,{condition:'fields'}],[0,{value:0}],[1,{mode:'fact'}],[1,{place:'board'}],[1,{text:'另一个问题'}],[2,{id:'previous'}]])
  const reference = addedRecord([], [{id:'r1',version:'v1'},{id:'r2',version:'v2'}], {version:'v1'})
  eq(reference,'r1')
  rejectsChanges([{type:'reference',version:'v1'},{type:'revoke',id:reference}],
    next => checkReference(next,matter,'v1',reference), [[0,{version:'v2'}],[1,{id:'r2'}]])

  const routes = [{id:'r1',text:'路一'},{id:'r2',text:'路二'}]
  const conditions = [{id:'mentor',label:'带教',values:['有','无'],verified:null}]
  const config = {type:'configure',routeIds:routes.map(r=>r.id),conditionIds:conditions.map(c=>c.id)}
  rejectsChanges([config],next=>checkConfiguration(next,matter,routes,conditions),
    [[0,{routeIds:['other',routes[1].id]}],[0,{conditionIds:['other']}]])
  rejectsChanges([{type:'start',scenario:'career',topic:'我的主题',entry:'lab'}],
    next => startFor(next,'career','我的主题','lab'), [[0,{topic:'其他主题'}],[0,{scenario:'research'}],[0,{entry:'explore'}]])
  const answers = [{slot:'goal',question:'问题一',text:'选择一',skip:false},{slot:'lean',question:'问题二',text:'选择二',skip:false}]
  rejectsChanges([...answers.map(answer => ({type:'answer',...answer})),{type:'board'},{type:'geoBegin',index:0},{type:'geoVisit',index:3,excavated:false}],
    next => checkExploration(next,matter,answers,3), [[0,{slot:'lean'}],[0,{text:'其他选择'}],[1,{question:'问题一'}],[1,{skip:true}],
      [3,{index:3}],[4,{index:2}],[4,{excavated:true}]])
})

test('页面先显示结果时仍等待迟到的命令，回执缺失时按期失败', async () => {
  const {add, commands} = collectCommands(200)
  const row = {target:'m', command:{type:'labValue'}, requestId:'first'}
  add(Promise.resolve(row))
  const pending = commands(next => {
    next('labValue','m')
    return next('labValue','m').requestId
  })
  setTimeout(() => add(Promise.resolve({...row, requestId:'second'})), 10)
  eq(await pending, 'second')
  await assert.rejects(commands(next => next('labValue','m')), /labValue/)
})
