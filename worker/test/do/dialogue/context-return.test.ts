import { configureFixture } from '../helpers/seed-lab'
import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { beforeEach, expect, it, vi } from 'vitest'
import type { Env } from '../../../src/env'
import { completionFrames, fakeCompletion, sampleOutput } from '../../../src/ai/fake'
import { uuidv7 } from '../../../src/lib/ids'
import { appendMatterEvent } from '../../../src/modules/b1/core/events'
import { projectMatter } from '../../../src/modules/b1/core/projection'
import { matterEvents } from '../helpers/matter-events'
import { accepted, openMatter, scenes } from './context-fixture'

vi.mock('../../../src/ai/fake', { spy: true })
beforeEach(() => { vi.mocked(fakeCompletion).mockReset().mockImplementation(spec => completionFrames(spec, sampleOutput(spec))) })

it.each(scenes)('AT06 $scenario 解除单个档案引用、旧游标和重发', async scene => {
  const f = await openMatter(scene), other = await openMatter(scene, f.cookie)
  const profile = uuidv7(), kept = uuidv7()
  const visitorId = f.cookie.slice('prism_session='.length).split('.')[0]
  const visitor = (env as unknown as Env).VISITORS.getByName(visitorId)
  await runInDurableObject(visitor, (_, ctx) => ctx.storage.sql.exec(
    "INSERT INTO profile(profile_id,user_id,category,text,created_at,updated_at) VALUES(?,?,'memory',?,1,1)", profile, visitorId, scene.said))
  for (const matter of [f, other]) await runInDurableObject(matter.stub, (_, ctx) => {
    const sql = ctx.storage.sql
    for (const [id, text] of [[profile, scene.said], [kept, '另一个档案']]) {
      sql.exec(`INSERT INTO profile_snapshot(matter_id,profile_id,profile_revision_number,category,slot,text,selected_at)
        VALUES(?,?,1,'memory','experience',?,1)`, matter.id, id, text)
    }
    sql.exec(`INSERT INTO checklist_item(matter_id,slot,value_text,status,origin,profile_id,updated_at)
      VALUES(?,'experience',?,'confirmed','profile',?,1)`, matter.id, scene.said, profile)
    appendMatterEvent(sql, matter.id, 'snapshot', { matter: projectMatter(sql, matter.id, 0) })
  })
  const before = await f.snapshot()
  vi.mocked(fakeCompletion).mockClear()
  const requestId = uuidv7(), command = { type: 'detachProfile', id: profile }
  const http = await accepted(await f.post(command, requestId))
  expect((await accepted(await f.post(command, requestId))).data).toEqual(http.data)
  const after = await f.snapshot(before.seq)
  expect(after.seq).toBe(http.data.seq)
  expect(after.seq).toBeGreaterThan(before.seq)
  expect(after.profiles.map(p => p.id)).toEqual([kept])
  expect(after.known.experience).toBeUndefined()
  expect(JSON.stringify(after)).not.toContain(scene.said)
  expect(await runInDurableObject(f.stub, (_, ctx) => ctx.storage.sql.exec(
    "SELECT status,value_text,profile_id FROM checklist_item WHERE slot='experience'").one()))
    .toEqual({ status: 'retracted', value_text: null, profile_id: null })
  expect((await other.snapshot()).known.experience).toBe(scene.said)
  expect(await runInDurableObject(visitor, (_, ctx) => ctx.storage.sql.exec('SELECT text FROM profile WHERE profile_id=?', profile).one().text)).toBe(scene.said)
  expect((await f.post(command)).status).toBe(404)
  expect(fakeCompletion).not.toHaveBeenCalled()
  console.info('T06_CONTEXT ' + JSON.stringify({ scenario: scene.scenario, request: { requestId, command }, http, sse: { type: 'snapshot', seq: after.seq, matter: after } }))
})

it.each(scenes)('AT06 $scenario 已登记的路线和条件先带回，重发只生成一次追问', async scene => {
  const f = await openMatter(scene)
  await accepted(await configureFixture(f,{routes:[{text:scene.route},{text:'备选方向'}],
    conditions:[{label:scene.label,values:['有','无']}]}))
  vi.mocked(fakeCompletion).mockClear()
  const before = await f.snapshot(), requestId = uuidv7(), command = { type: 'carryToExplore' }
  const http = await accepted(await f.post(command, requestId))
  expect((await accepted(await f.post(command, requestId))).data).toEqual(http.data)
  await f.wait(http.data.taskId)
  const after = await f.snapshot()
  expect(after).toMatchObject({ known: { routes: scene.route+' / 备选方向', limit: scene.label }, returnFromLab: true })
  expect(after.messages.at(-1)).toMatchObject({ kind: 'question', done: true })
  expect(['routes','limit']).not.toContain(after.messages.at(-1)?.slot)
  expect(fakeCompletion).toHaveBeenCalledTimes(1)
  expect(await runInDurableObject(f.stub, (_, ctx) => ctx.storage.sql.exec(
    "SELECT slot FROM checklist_item WHERE origin='lab' ORDER BY slot").toArray())).toEqual([{ slot: 'limit' }])
  for await (const frame of matterEvents(f.cookie, f.id, before.seq)) {
    expect(frame).toMatchObject({ type: 'patch', set: { known: after.known, returnFromLab: true } })
    console.info('T06_CONTEXT ' + JSON.stringify({ scenario: scene.scenario, request: { requestId, command }, http, sse: frame }))
    break
  }
})

it.each(scenes)('AT06 $scenario 岔路已配置时带回当前条件，模型失败时保留带回信息和重试入口', async scene => {
  const f = await openMatter(scene)
  await runInDurableObject(f.stub, (_, ctx) => {
    const sql = ctx.storage.sql
    sql.exec("INSERT INTO matter_route(route_id,matter_id,label,status,origin,sort_order,created_at,updated_at) VALUES(?,?,?,'accepted','user',0,1,1)",
      uuidv7(), f.id, scene.route)
    for (const [label, inLab] of [[scene.label, 1], ['尚未加入', 0]]) {
      sql.exec(`INSERT INTO lab_condition(condition_id,matter_id,label,value_a,value_b,in_lab,origin,sort_order,created_at,updated_at)
        VALUES(?,?,?,'有','无',?,'direct',0,1,1)`, uuidv7(), f.id, label, inLab)
    }
    sql.exec('UPDATE matter_state SET lab_ready=1 WHERE matter_id=?', f.id)
  })
  vi.mocked(fakeCompletion).mockImplementation(() => { throw Error('fake unavailable') })
  const receipt = await accepted(await f.post({ type: 'carryToExplore' }))
  await f.wait(receipt.data.taskId)
  const after = await f.snapshot()
  expect(after.known).toMatchObject({ routes: scene.route, limit: scene.label })
  expect(after.messages.at(-1)).toMatchObject({ done: true, kind: 'note', retry: true })
  expect(vi.mocked(fakeCompletion).mock.lastCall?.[0].state).toMatchObject({ requestedSlot: 'reason' })
  vi.mocked(fakeCompletion).mockImplementation(spec => completionFrames(spec, sampleOutput(spec)))
  const route = after.routeLedger![0]
  await accepted(await f.post({type:'route',op:'withdraw',id:route.id},undefined,route.revision))
  await runInDurableObject(f.stub,(_,ctx)=>{ctx.storage.sql.exec('UPDATE lab_condition SET in_lab=0')})
  const cleared = await accepted(await f.post({ type: 'carryToExplore' }))
  await f.wait(cleared.data.taskId)
  const latest = await f.snapshot()
  expect(latest.seq).toBeGreaterThan(after.seq)
  expect(latest.known).toEqual({ topic: scene.topic })
  expect(latest.messages.at(-1)).toMatchObject({ slot: 'routes', done: true })
}, 16_000)

it('AT06 核心项齐全时由 A1 决定继续追问的方向', async () => {
  const scene = scenes[0]
  const f = await openMatter(scene)
  await accepted(await configureFixture(f,{routes:[{text:scene.route},{text:'备选方向'}],
    conditions:[{label:scene.label,values:['有','无']}]}))
  await runInDurableObject(f.stub, (_, ctx) => {
    ctx.storage.sql.exec(`INSERT INTO checklist_item(matter_id,slot,value_text,status,origin,updated_at)
      VALUES(?,'reason',?,'confirmed','answer',?)`, f.id, '想积累不同类型的经验', Date.now())
  })
  const model = vi.mocked(fakeCompletion)
  model.mockClear().mockImplementation(spec => completionFrames(spec, sampleOutput({
    ...spec, state: { ...spec.state as object, requestedSlot: 'deadline' },
  })))
  const { data } = await accepted(await f.post({ type: 'carryToExplore' }))
  await f.wait(data.taskId)
  expect(model).toHaveBeenCalledTimes(1)
  expect(model.mock.lastCall?.[0].state).toMatchObject({ missingCoreSlots: [] })
  expect(model.mock.lastCall?.[0].state).not.toHaveProperty('requestedSlot')
  expect((await f.snapshot()).messages.at(-1)).toMatchObject({ text: expect.stringContaining('最晚什么时候'), kind: 'question', done: true })
})

it.each(scenes)('AT06 $scenario 解除引用后丢弃已发送 A1 的迟到文本与分类', async scene => {
  const f = await openMatter(scene), id = uuidv7()
  await accepted(await f.post({type:'route',op:'add',label:scene.route},undefined,0))
  const q = (await f.snapshot()).messages.at(-1)!
  await runInDurableObject(f.stub, (_, ctx) => {
    ctx.storage.sql.exec(`INSERT INTO profile_snapshot(matter_id,profile_id,profile_revision_number,category,text,selected_at)
      VALUES(?,?,1,'memory',?,1)`, f.id, id, scene.said)
  })
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  vi.mocked(fakeCompletion).mockClear().mockImplementation(spec => {
    if (!spec.manifest.profiles.includes(id)) return completionFrames(spec, sampleOutput(spec))
    const frames = completionFrames(spec, { ...sampleOutput(spec),
      notes: [{ slot: 'experience', value: scene.said, status: 'answered', source_message_id: (spec.state as { utteranceId: string }).utteranceId }] })
    return new Response(new ReadableStream({ async start(controller) {
      await gate
      controller.enqueue(new Uint8Array(await frames.arrayBuffer()))
      controller.close()
    } }), { headers: { 'content-type': 'text/event-stream' } })
  })
  try {
    const running = await accepted(await f.post({ type: 'answer', slot: q.slot, question: q.text, skip: false, text: scene.route }))
    await expect.poll(() => vi.mocked(fakeCompletion).mock.calls.length).toBe(1)
    expect(vi.mocked(fakeCompletion).mock.calls[0][0].manifest.profiles).toContain(id)
    const detached = await accepted(await f.post({ type: 'detachProfile', id }))
    release()
    await f.wait(running.data.taskId)
    await f.wait(detached.data.taskId)
    const after = await f.snapshot()
    expect(after.seq).toBeGreaterThanOrEqual(detached.data.seq)
    expect(after.known.experience).toBeUndefined()
    expect(after.known.routes).toBe(scene.route)
    expect(after.generating).toBe(false)
    expect(after.messages.at(-1)).toMatchObject({ kind: 'question', done: true })
    expect(JSON.stringify(after)).not.toContain(scene.said)
    expect(fakeCompletion).toHaveBeenCalledTimes(2)
  } finally { release() }
})

it.each(scenes)('AT06 $scenario 后续追问也不能流出已经带回的路线', async scene => {
  const f = await openMatter(scene)
  await accepted(await f.post({type:'route',op:'add',label:scene.route},undefined,0))
  const carry = await accepted(await f.post({ type: 'carryToExplore' }))
  await f.wait(carry.data.taskId)
  const q = (await f.snapshot()).messages.at(-1)!
  vi.mocked(fakeCompletion).mockImplementation(spec => completionFrames(spec,
    sampleOutput(spec)))
  const answer = await accepted(await f.post({ type: 'answer', slot: q.slot, question: q.text, skip: true, text: '跳过' }))
  await f.wait(answer.data.taskId)
  const after = await f.snapshot()
  const question = after.messages.at(-1)!
  expect(question).toMatchObject({ done: true, kind: 'question' })
  const published: string[] = []
  for await (const frame of matterEvents(f.cookie, f.id, answer.data.seq)) {
    if (frame.type === 'text' && frame.message === question.id) published.push(frame.chunk)
    if (frame.type === 'message' && frame.message.id === question.id && frame.message.text) published.push(frame.message.text)
    if (frame.seq >= after.seq) break
  }
  expect(published).toEqual([question.text])
})
