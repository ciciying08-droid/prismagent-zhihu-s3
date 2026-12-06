import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Matter } from '@prism/shared/domain/types'
import type { A1Chat } from '@prism/shared'
import { progress } from '@prism/shared/domain/rules'
import { completionFrames, fakeCompletion, sampleOutput } from '../../../src/ai/fake'
import { uuidv7 } from '../../../src/lib/ids'
import type { Env } from '../../../src/env'
import { appendMatterEvent } from '../../../src/modules/b1/core/events'
import { projectMatter } from '../../../src/modules/b1/core/projection'
import { matterEvents } from '../helpers/matter-events'

vi.mock('../../../src/ai/fake', { spy: true })
beforeEach(() => {
  vi.mocked(fakeCompletion).mockReset()
  vi.mocked(fakeCompletion).mockImplementation(spec => completionFrames(spec, sampleOutput(spec)))
})
afterEach(() => vi.restoreAllMocks())
const cases = [
  ['career', '我在比较内部转产品和留在运营', '同事的转岗经历'],
  ['research', '我在比较问卷研究和公开数据分析', '往届同学的研究经历'],
] as const

async function start(scenario: string, topic: string) {
  const session = await exports.default.fetch('https://prism.test/api/session', { method: 'POST', body: '{}' })
  const cookie = session.headers.get('set-cookie')!.split(';')[0]
  const post = (path: string, command: object, requestId = uuidv7()) => exports.default.fetch('https://prism.test/api' + path, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ requestId, command }),
  })
  const response = await post('/commands', { type: 'start', topic, scenario })
  expect(response.status).toBe(200)
  const { created: id, taskId } = (await response.json() as { data: { created: string; taskId: string } }).data
  const stub = (env as unknown as Env).MATTERS.getByName(id)
  const settled = (task: string) => runInDurableObject(stub, (_, ctx) => ctx.storage.sql.exec(
    'SELECT status,runtime_purged_at FROM gen_run WHERE task_id=? ORDER BY attempt', task).toArray())
  await expect.poll(() => settled(taskId), { timeout: 8000 }).toEqual([
    { status: 'completed', runtime_purged_at: expect.any(Number) },
  ])
  const snapshot = async (since?: number): Promise<Matter> => {
    for await (const event of matterEvents(cookie, id, since)) {
      expect(event.type).toBe('snapshot')
      if (event.type === 'snapshot') return event.matter
    }
    throw Error('missing snapshot')
  }
  return { id, stub, cookie, post, snapshot, settled, path: '/matters/' + id + '/commands' }
}

it.each(cases)('AT06 %s 指定追问命中目标，20 轮时只加一次额度且重放不再发送', async (scenario, topic) => {
  const f = await start(scenario, topic)
  // Deadline is deliberately different from the usual first missing slot (routes).
  vi.mocked(fakeCompletion).mockClear()
  const first = await f.post(f.path, { type: 'askSlot', slot: 'deadline' })
  expect(first.status).toBe(200)
  const receipt = (await first.json() as { data: { taskId: string; seq: number } }).data
  await expect.poll(() => f.settled(receipt.taskId), { timeout: 8000 }).toEqual([
    { status: 'completed', runtime_purged_at: expect.any(Number) },
  ])
  expect((await f.snapshot()).messages.at(-1)).toMatchObject({ kind: 'question', slot: 'deadline', done: true })
  expect((await f.snapshot()).allowance).toBe(20)
  expect(fakeCompletion).toHaveBeenCalledTimes(1)
  expect(vi.mocked(fakeCompletion).mock.calls[0][0].state).toMatchObject({ requestedSlot: 'deadline' })

  // Fixture restores the first 20 rounds; the actual boundary command uses public HTTP.
  await runInDurableObject(f.stub, (_, ctx) => {
    for (let n = 0; n < 20; n++) {
      const q = uuidv7(), at = Date.now() - 60_000 + n
      ctx.storage.sql.exec(`INSERT INTO message(message_id,matter_id,role,kind,text,slot,created_at,updated_at)
        VALUES(?,?,'ai','question','比较方向','routes',?,?)`, q, f.id, at, at)
      ctx.storage.sql.exec(`INSERT INTO message(message_id,matter_id,role,kind,text,slot,reply_to_message_id,created_at,updated_at)
        VALUES(?,?,'user','skip','跳过','routes',?,?,?)`, uuidv7(), f.id, q, at, at)
    }
  })
  vi.mocked(fakeCompletion).mockClear()
  const requestId = uuidv7(), command = { type: 'askSlot', slot: 'experience' }
  const response = await f.post(f.path, command, requestId)
  expect(response.status).toBe(200)
  const http = await response.clone().json()
  const limited = (await response.json() as { data: { taskId: string; seq: number } }).data
  expect((await (await f.post(f.path, command, requestId)).json() as { data: object }).data).toEqual(limited)
  await expect.poll(() => f.settled(limited.taskId), { timeout: 8000 }).toEqual([
    { status: 'completed', runtime_purged_at: expect.any(Number) },
  ])
  const snapshot = await f.snapshot()
  expect(snapshot.allowance).toBe(21)
  expect(snapshot.messages.at(-1)).toMatchObject({ slot: 'experience', kind: 'question', done: true })
  expect(fakeCompletion).toHaveBeenCalledTimes(1)
  await runInDurableObject(f.stub, (_, ctx) => {
    expect(ctx.storage.sql.exec('SELECT COUNT(*) AS n FROM gen_task WHERE trigger_request_id=?', requestId).one().n).toBe(1)
  })
  for await (const event of matterEvents(f.cookie, f.id, receipt.seq)) {
    if (event.type === 'patch' && event.set.allowance !== undefined) {
      expect(event.set.allowance).toBe(21)
      console.info('T06_EVIDENCE ' + JSON.stringify({ scenario, request: { requestId, command }, http,
        sse: `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
        finalQuestion: snapshot.messages.at(-1), fakeSends: vi.mocked(fakeCompletion).mock.calls.length }))
      break
    }
  }
}, 25_000)

it.each(cases)('AT06 %s 撤回答案清理同项档案和旧事件，下一问由 A1 重新生成', async (scenario, topic, answer) => {
  const f = await start(scenario, topic)
  const removed = uuidv7(), kept = uuidv7()
  await runInDurableObject(f.stub, (_, ctx) => {
    const sql = ctx.storage.sql, at = Date.now()
    sql.exec(`INSERT INTO checklist_item(matter_id,slot,value_text,status,origin,profile_id,updated_at)
      VALUES(?,'experience',?,'confirmed','profile',?,?)`, f.id, answer, removed, at)
    for (const [id, slot, text] of [[removed, 'experience', answer], [kept, 'deadline', '八周内决定']]) {
      sql.exec(`INSERT INTO profile_snapshot(matter_id,profile_id,profile_revision_number,category,slot,text,selected_at)
        VALUES(?,?,1,'经历',?,?,?)`, f.id, id, slot, text, at)
    }
    appendMatterEvent(sql, f.id, 'snapshot', { matter: projectMatter(sql, f.id, 1) })
  })
  const before = await f.snapshot()
  vi.mocked(fakeCompletion).mockClear()
  const requestId = uuidv7(), command = { type: 'retractAnswer', slot: 'experience' }
  const response = await f.post(f.path, command, requestId)
  expect(response.status).toBe(200)
  const http = await response.clone().json()
  const receipt = (await response.json() as { data: { seq: number; taskId: string } }).data
  expect((await (await f.post(f.path, command, requestId)).json() as { data: object }).data).toEqual(receipt)
  await expect.poll(() => f.settled(receipt.taskId), { timeout: 8000 }).toMatchObject([{ status: 'completed' }])
  const after = await f.snapshot(before.seq)
  expect(after.seq).toBeGreaterThan(before.seq)
  expect(after.known.experience).toBeUndefined()
  expect(after.loss).toContain('参考的经验')
  expect(progress(after)).toBe(progress(before))
  expect(after.understandingEnough).toBe(false)
  expect(after.profiles.map(p => p.id)).toEqual([kept])
  expect(after.messages.at(-1)).toMatchObject({ role: 'ai', kind: 'question', done: true })
  expect(after.allowance).toBe(before.allowance)
  expect(fakeCompletion).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(after)).not.toContain(answer)
  await runInDurableObject(f.stub, (_, ctx) => {
    const sql = ctx.storage.sql
    expect(sql.exec("SELECT status,profile_id FROM checklist_item WHERE slot='experience'").one())
      .toEqual({ status: 'retracted', profile_id: null })
    expect(sql.exec('SELECT COUNT(*) AS n FROM gen_task WHERE trigger_request_id=?', requestId).one().n).toBe(1)
    expect(sql.exec('SELECT MIN(seq) AS seq FROM event_log').one().seq).toBeGreaterThan(before.seq)
    expect(JSON.stringify(sql.exec('SELECT payload_json FROM event_log').toArray())).not.toContain(answer)
  })
  expect((await f.post(f.path, { type: 'retractAnswer', slot: 'lean' })).status).toBe(404)
  const frame = { type: 'snapshot', seq: after.seq, matter: after }
  console.info('T06_EVIDENCE ' + JSON.stringify({ scenario, request: { requestId, command }, http,
    sse: `id: ${after.seq}\nevent: snapshot\ndata: ${JSON.stringify(frame)}\n\n`,
    progressBefore: progress(before), progressAfter: progress(after), fakeSends: vi.mocked(fakeCompletion).mock.calls.length }))
}, 16_000)

it.each(cases)('AT06 %s 撤回与 A1 在途结果交错时，旧结果不能恢复已撤回项', async (scenario, topic, answer) => {
  const f = await start(scenario, topic)
  const question = (await f.snapshot()).messages.at(-1)!
  await runInDurableObject(f.stub, (_, ctx) => ctx.storage.sql.exec(
    "INSERT INTO checklist_item(matter_id,slot,value_text,status,origin,updated_at) VALUES(?,'routes','旧方向','confirmed','answer',?)", f.id, Date.now()))
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  vi.mocked(fakeCompletion).mockClear()
  vi.mocked(fakeCompletion).mockImplementation(spec => {
    if (!(spec.state as { utteranceId?: string }).utteranceId) return completionFrames(spec, sampleOutput(spec))
    const output = sampleOutput(spec) as A1Chat
    output.notes = [{ slot: 'routes', value: answer, source_message_id: (spec.state as { utteranceId: string }).utteranceId, status: 'answered' }]
    output.understanding = 99
    const body = completionFrames(spec, output)
    return new Response(new ReadableStream({ async start(controller) {
      await gate
      controller.enqueue(new Uint8Array(await body.arrayBuffer()))
      controller.close()
    } }), { headers: { 'content-type': 'text/event-stream' } })
  })
  try {
    const sent = await f.post(f.path, { type: 'answer', slot: question.slot, question: question.text, text: answer, skip: false })
    expect(sent.status).toBe(200)
    const task = (await sent.json() as { data: { taskId: string } }).data.taskId
    await expect.poll(() => vi.mocked(fakeCompletion).mock.calls.length).toBe(1)
    vi.mocked(fakeCompletion).mockClear()
    const retract = await f.post(f.path, { type: 'retractAnswer', slot: 'routes' })
    expect(retract.status).toBe(200)
    const { data: { taskId: replacement } } = await retract.json() as { data: { taskId: string } }
    await expect.poll(() => f.settled(replacement), { timeout: 8000 }).toMatchObject([{ status: 'completed' }])
    const withdrawn = await f.snapshot()
    release()
    await expect.poll(() => f.settled(task), { timeout: 8000 }).toEqual([
      { status: 'completed', runtime_purged_at: expect.any(Number) },
    ])
    const after = await f.snapshot()
    expect(after.known.routes).toBeUndefined()
    expect(progress(after)).toBe(progress(withdrawn))
    expect(after.messages.at(-1)).toEqual(withdrawn.messages.at(-1))
    expect(fakeCompletion).toHaveBeenCalledTimes(1)
  } finally { release() }
}, 16_000)

it.each(cases)('AT06 %s 定向追问失败后可重试原来的清单项', async (scenario, topic) => {
  const f = await start(scenario, topic)
  vi.mocked(fakeCompletion).mockImplementation(spec => completionFrames(spec, { next_question: {} }))
  const response = await f.post(f.path, { type: 'askSlot', slot: 'deadline' })
  expect(response.status).toBe(200)
  const receipt = (await response.json() as { data: { taskId: string; seq: number } }).data
  await expect.poll(() => f.settled(receipt.taskId), { timeout: 8000 }).toMatchObject([{ status: 'failed' }, { status: 'failed' }])
  expect((await f.snapshot()).messages.at(-1)).toMatchObject({ done: true, kind: 'note', retry: true })
  vi.mocked(fakeCompletion).mockImplementation(spec => completionFrames(spec, sampleOutput(spec)))
  const retry = await f.post(f.path, { type: 'continueChat' })
  expect(retry.status).toBe(200)
  const { data: { taskId } } = await retry.json() as { data: { taskId: string } }
  await expect.poll(() => f.settled(taskId)).toMatchObject([{ status: 'completed' }])
  expect((await f.snapshot()).messages.at(-1)).toMatchObject({ slot: 'deadline', kind: 'question', done: true })
}, 16_000)

it.each([
  { failure: '上游抛错', errorCode: 'UPSTREAM_ERROR', sends: 2 },
  { failure: '预算拒绝', errorCode: 'RATE_LIMITED', sends: 0 },
  { failure: '两次输出不合格', errorCode: 'MODEL_OUTPUT_INVALID', sends: 2 },
])('$failure 后显示重试入口并保留本轮用户原话', async ({ failure, errorCode, sends }) => {
  const topic = '养猫还是养狗'
  const f = await start('research', topic)
  const metrics = (env as unknown as Env).METRICS.getByName('global')
  const model = vi.mocked(fakeCompletion)
  const question = (await f.snapshot()).messages.at(-1)!
  if (failure === '上游抛错') model.mockImplementation(() => { throw Error('fake unavailable') })
  if (failure === '两次输出不合格') model.mockImplementation(spec => completionFrames(spec, { next_question: {} }))
  if (failure === '预算拒绝') {
    await runInDurableObject(metrics, (_, ctx) => ctx.storage.kv.put('daily_limit_micro_cny', 0))
  }
  try {
    model.mockClear()
    const response = await f.post(f.path, { type: 'answer', question: question.text, text: '猫和狗', skip: false })
    expect(response.status).toBe(200)
    const { data: { taskId } } = await response.json() as { data: { taskId: string } }
    await expect.poll(() => f.settled(taskId)).toHaveLength(sends || 1)
    await expect.poll(async () => (await f.snapshot()).messages.at(-1)).toMatchObject({
      role: 'ai', done: true, kind: 'note', retry: true, text: '这一轮没想好，请重试。',
    })
    expect((await f.snapshot()).dialogue.at(-1)?.answer).toBe('猫和狗')
    expect(await runInDurableObject(f.stub, (_, ctx) => ctx.storage.sql.exec(
      'SELECT status,error_code FROM gen_task WHERE task_id=?', taskId).one()))
      .toEqual({ status: 'failed', error_code: errorCode })
    expect(model).toHaveBeenCalledTimes(sends)
  } finally {
    if (failure === '预算拒绝') {
      await runInDurableObject(metrics, (_, ctx) => ctx.storage.kv.delete('daily_limit_micro_cny'))
    }
  }
}, 25_000)

it('旧的单选和独占标记仍能提交多项与补充文字', async () => {
  const f = await start('research', '养猫还是养狗')
  const question = (await f.snapshot()).messages.at(-1)!
  const options = { multi: false, items: [{ text: '养猫', alone: false }, { text: '养狗', alone: true }] }
  await runInDurableObject(f.stub, (_, ctx) => {
    ctx.storage.sql.exec('UPDATE message SET options_json=? WHERE message_id=?', JSON.stringify(options), question.id)
  })
  expect((await f.snapshot()).messages.at(-1)?.options).toEqual(options)
  const text = '养猫 / 养狗 / 先核实照料时间'
  const response = await f.post(f.path, { type: 'answer', slot: question.slot, question: question.text, text, skip: false })
  expect(response.status).toBe(200)
  const { data: { taskId } } = await response.json() as { data: { taskId: string } }
  await expect.poll(() => f.settled(taskId), { timeout: 8000 }).toEqual([
    { status: 'completed', runtime_purged_at: expect.any(Number) },
  ])
  const after = await f.snapshot()
  expect(after.known.routes).toBe('养猫 / 养狗')
  expect(after.dialogue.at(-1)?.answer).toBe(text)
  expect(after.messages.find(message => message.id === question.id)?.options).toEqual(options)
})

it.each(cases)('%s 撤回最近一次回答后，原问题重新等待回答，重放不再改动', async (scenario, topic) => {
  const f = await start(scenario, topic)
  const before = await f.snapshot()
  const question = before.messages.at(-1)!
  expect(question).toMatchObject({ kind: 'question', done: true })
  vi.mocked(fakeCompletion).mockImplementation(spec=>completionFrames(spec,{
    ...sampleOutput(spec),ledger_ops:[{op:'add_route',slot:'',route_quote:'',route_id:'',label:'参加试点',detail:'',quote:'参加试点',
      source_message_id:(spec.state as {utteranceId:string}).utteranceId,condition:{label:'',values:[],effects:[]}}],
  }))
  const answered = await f.post(f.path, { type: 'answer', slot: question.slot, question: question.text, text: '参加试点', skip: false })
  expect(answered.status).toBe(200)
  const { taskId } = (await answered.json() as { data: { taskId: string } }).data
  await expect.poll(() => f.settled(taskId), { timeout: 8000 }).toEqual([
    { status: 'completed', runtime_purged_at: expect.any(Number) },
  ])
  const mid = await f.snapshot()
  expect(mid.dialogue).toHaveLength(1)
  expect(mid.known.routes).toBe('参加试点')
  const requestId = uuidv7(), command = { type: 'undoAnswer' }
  const response = await f.post(f.path, command, requestId)
  expect(response.status).toBe(200)
  const receipt = (await response.json() as { data: object }).data
  expect((await (await f.post(f.path, command, requestId)).json() as { data: object }).data).toEqual(receipt)
  const after = await f.snapshot(mid.seq)
  expect(after.dialogue).toHaveLength(0)
  expect(after.known.routes).toBeUndefined()
  expect(after.routeLedger).toContainEqual(expect.objectContaining({label:'参加试点',status:'withdrawn'}))
  expect(after.messages.at(-1)).toMatchObject({ id: question.id, kind: 'question', done: true })
  expect(JSON.stringify(after.messages)).not.toContain('参加试点')
  // 撤回后可以对同一个问题重新作答。
  const again = await f.post(f.path, { type: 'answer', slot: question.slot, question: question.text, text: '改成另一个', skip: false })
  expect(again.status).toBe(200)
  // 没有可撤回的回答时明确拒绝。
  const empty = await start(scenario, topic)
  expect((await empty.post(empty.path, { type: 'undoAnswer' })).status).toBe(422)
}, 20_000)
