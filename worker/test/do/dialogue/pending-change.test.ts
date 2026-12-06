import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import type { A1Chat } from '@prism/shared'
import type { Matter } from '@prism/shared/domain/types'
import { uuidv7 } from '../../../src/lib/ids'
import type { Env } from '../../../src/env'
import { completionFrames, fakeCompletion, sampleOutput } from '../../../src/ai/fake'
import { matterEvents } from '../helpers/matter-events'
import {accepted,openMatter} from './context-fixture'

vi.mock('../../../src/ai/fake', { spy: true })
afterEach(() => vi.restoreAllMocks())

async function snapshot(cookie: string, matterId: string): Promise<Matter> {
  for await (const frame of matterEvents(cookie, matterId)) {
    if (frame.type === 'snapshot') return frame.matter
  }
  throw Error('事项订阅未返回快照')
}

const scenarios = [
  { scenario: 'career', topic: '选研发还是产品', before: '收入稳定', after: '更看重有人带教' },
  { scenario: 'research', topic: '选应用研究还是基础研究', before: '课题延续性好', after: '更看重样本能取得' },
]
it.each(scenarios.flatMap(s => ['confirm', 'keep', 'invalid-source'].map(decision => ({ ...s, decision }))))(
  'AT06 $scenario 回答生成待确认卡，重开后 $decision 只生效一次', async ({ scenario, topic, before, after, decision }) => {
    const api = 'https://prism.test/api'
    const session = await exports.default.fetch(api + '/session', { method: 'POST', body: '{}' })
    const cookie = session.headers.get('set-cookie')!.split(';')[0]
    const post = (path: string, command: object, requestId = uuidv7(), expectedRevision?: number) =>
      exports.default.fetch(api + path, { method: 'POST', headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ requestId, command, expectedRevision }) })
    const start = await post('/commands', { type: 'start', topic, scenario, entry: 'explore' })
    const { data } = await start.json() as { data: { created: string; taskId: string } }
    const matterId = data.created, matter = (env as unknown as Env).MATTERS.getByName(matterId)
    const path = '/matters/' + matterId + '/commands'
    await expect.poll(() => runInDurableObject(matter, (_, ctx) => ctx.storage.sql.exec(
      'SELECT is_done FROM message WHERE task_id=?', data.taskId).one().is_done), { timeout: 7000 }).toBe(1)

    // T07/T08 supply the board node and lab route. Seed that state before testing the public dialogue commands.
    const nodeId = uuidv7(), reasonId = uuidv7(), routeId = uuidv7()
    await runInDurableObject(matter, (_, ctx) => {
      const sql = ctx.storage.sql, now = Date.now()
      sql.exec("UPDATE message SET slot='reason',text='目前看重什么？' WHERE task_id=?", data.taskId)
      sql.exec("INSERT INTO checklist_item(matter_id,slot,value_text,status,origin,updated_at) VALUES(?,'reason',?,'confirmed','answer',?)",
        matterId,before,now)
      sql.exec(`INSERT INTO strata_node(node_id,matter_id,kind,depth,origin,said,text,status,created_at,updated_at)
        VALUES(?,?,'cause','surface','user','reason',?,'accepted',?,?)`,nodeId,matterId,before,now,now)
      sql.exec("INSERT INTO matter_route(route_id,matter_id,label,status,origin,sort_order,created_at,updated_at) VALUES(?,?,?,'accepted','user',0,?,?)",
        routeId,matterId,topic,now,now)
      sql.exec("INSERT INTO lab_route(route_id,matter_id,sort_order,created_at,updated_at) VALUES(?,?,0,?,?)",
        routeId,matterId,now,now)
      sql.exec(`INSERT INTO lab_reason(reason_id,matter_id,route_id,text,origin,node_id,sort_order,created_at,updated_at)
        VALUES(?,?,?,?,'node',?,0,?,?)`,reasonId,matterId,routeId,before,nodeId,now,now)
      sql.exec('UPDATE matter_state SET lab_ready=1 WHERE matter_id=?', matterId)
    })
    vi.mocked(fakeCompletion).mockClear()
    vi.mocked(fakeCompletion).mockImplementation(spec => completionFrames(spec, {
      ...sampleOutput(spec) as A1Chat, utterance_kind: 'preference_change',
      notes: [{ slot: 'reason', value: after, source_message_id: (spec.state as { utteranceId: string }).utteranceId, status: 'answered' }],
      pending_change: { from_reason_id: decision === 'invalid-source' ? uuidv7() : reasonId,
        to_text: after, quote: after },
    }))
    const answer = { type: 'answer', slot: 'reason', question: '目前看重什么？', text: after, skip: false }
    const sent = await post(path, answer)
    expect(sent.status).toBe(200)
    const receipt = (await sent.json() as { data: { taskId: string; seq: number } }).data
    await expect.poll(() => runInDurableObject(matter, (_, ctx) => ctx.storage.sql.exec(
      "SELECT is_done FROM message WHERE task_id=? AND kind IN ('question','complete')", receipt.taskId).one().is_done), { timeout: 7000 }).toBe(1)
    const restored = await snapshot(cookie, matterId)
    expect(restored.known.reason).toBe(before)
    expect(restored.reasons).toMatchObject([{ id: reasonId, text: before, revision: 1 }])
    if (decision === 'invalid-source') {
      expect(restored.pendingChanges ?? []).toEqual([])
      expect(restored.messages.at(-1)).toMatchObject({ done: true, role: 'ai' })
      expect(vi.mocked(fakeCompletion)).toHaveBeenCalledTimes(1)
      return
    }
    expect(restored.pendingChanges).toMatchObject([{ toText: after, fromText: before, quote: after, revision: 1 }])
    expect(restored.messages.some(m => m.kind === 'note' && m.role === 'ai')).toBe(true)
    const card = restored.pendingChanges![0]
    let sawCard = false
    for await (const event of matterEvents(cookie, matterId, receipt.seq - 1)) {
      if (event.type === 'patch') {
        if (event.set.known) expect(event.set.known.reason).toBe(before)
        if (event.set.pendingChanges?.some(c => c.id === card.id)) sawCard = true
      }
      if (event.seq >= restored.seq) break
    }
    expect(sawCard).toBe(true)
    const cmd = { type: 'resolvePendingChange', id: card.id, decision }
    expect((await post(path, cmd, uuidv7(), card.revision + 1)).status).toBe(409)
    const key = uuidv7(), action = await post(path, cmd, key, card.revision)
    expect(action.status).toBe(200)
    const applied = (await action.json() as { data: object }).data
    expect((await (await post(path, cmd, key, card.revision)).json() as { data: object }).data).toEqual(applied)
    const again = await post(path, cmd, uuidv7(), card.revision + 1)
    expect(again.status).toBe(422)
    expect(await again.json()).toMatchObject({ error: { details: { reason: 'already_resolved' } } })
    const final = await snapshot(cookie, matterId)
    expect(final.pendingChanges ?? []).toEqual([])
    expect(final.known.reason).toBe(decision === 'confirm' ? after : before)
    // A confirmed rewrite no longer inherits the old route; the user links it again.
    expect(final.reasons).toMatchObject([decision === 'confirm'
      ? { route: '', associationStatus: '待关联', text: after, revision: 1 }
      : { route: routeId, text: before, revision: 1 }])
    expect(final.clues.find(n => n.id === nodeId)?.status).toBe(decision === 'confirm' ? '不相关' : '已认可')
    expect(final.clues.filter(n => n.text === after)).toHaveLength(decision === 'confirm' ? 1 : 0)
  }, 16_000)

it.each([false, true])('剖面是否在确认前生成（%s）都可改写理由且不会留下孤立节点',async(buildBoard)=>{
  vi.mocked(fakeCompletion).mockImplementation(spec=>{
    if (!spec.chat) return completionFrames(spec,sampleOutput(spec))
    const output=sampleOutput(spec) as A1Chat
    const context=spec.state as { utteranceId?:string; reasons?:{id:string;text:string}[] }
    const said=spec.transcript?.find(m=>m.id===context.utteranceId)
    if (said?.text==='我更熟悉问卷的设计') {
      output.ledger_ops=[{op:'add_reason',slot:'',route_id:'',label:'',detail:said.text,quote:said.text,
        source_message_id:said.id!,route_quote:'',condition:{label:'',values:[],effects:[]}}]
    }
    if (said?.text==='我能拿到已有的数据样本') {
      output.utterance_kind='preference_change'
      output.pending_change={from_reason_id:context.reasons?.[0]?.id ?? '',to_text:said.text,quote:said.text}
    }
    return completionFrames(spec,output)
  })
  const matter=await openMatter({scenario:'research',topic:'比较问卷与公开数据'})
  for (const text of ['我更熟悉问卷的设计','我能拿到已有的数据样本']) {
    const question=(await matter.snapshot()).messages.filter(m=>m.kind==='question').at(-1)!
    const {data}=await accepted(await matter.post({type:'answer',question:question.text,text,skip:false}))
    await matter.wait(data.taskId)
  }
  const state=await matter.snapshot()
  expect(state.known.reason).toBe('我更熟悉问卷的设计')
  const card=state.pendingChanges?.[0]
  expect(card).toMatchObject({fromText:'我更熟悉问卷的设计',toText:'我能拿到已有的数据样本'})
  if (buildBoard) {
    await accepted(await matter.post({type:'route',op:'add',label:'问卷'},undefined,0))
    await runInDurableObject(matter.stub, (_, { storage: { sql } }) => sql.exec('UPDATE matter_state SET understanding=65'))
    await accepted(await matter.post({type:'board'}))
  }
  await accepted(await matter.post({type:'resolvePendingChange',id:card!.id,decision:'confirm'},undefined,card!.revision))
  const updated = await matter.snapshot()
  expect(updated.known.reason).toBe('我能拿到已有的数据样本')
  expect(updated.clues.filter(clue => clue.said === '理由')).toEqual(buildBoard ? [
    expect.objectContaining({text:'我更熟悉问卷的设计',status:'不相关'}),
    expect.objectContaining({text:'我能拿到已有的数据样本',status:'已认可'}),
  ] : [])
})
