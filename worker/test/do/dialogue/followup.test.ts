import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { uuidv7 } from '../../../src/lib/ids'
import type { Env } from '../../../src/env'

import { completionFrames, fakeCompletion, sampleOutput } from '../../../src/ai/fake'
import type { A1Chat } from '@prism/shared'
import { progress } from '@prism/shared/domain/rules'
import { matterEvents } from '../helpers/matter-events'
vi.mock('../../../src/ai/fake', { spy: true })
afterEach(() => vi.restoreAllMocks())

const url = 'https://prism.test/api'
it.each([
  ['career', '我在比较产品和研发方向', '产品与研发'],
  ['research', '我在比较读研和实验室', '读研与进实验室'],
])('AT06 %s 回答当前问题，重放只记一次并生成下一问', async (scenario, topic, answer) => {
  const session = await exports.default.fetch(url + '/session', { method: 'POST', body: '{}' })
  const cookie = session.headers.get('set-cookie')!.split(';')[0]
  const post = (path: string, command: object, requestId = uuidv7()) => exports.default.fetch(url + path, { method: 'POST',
    headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ requestId, command }) })
  const start = await post('/commands', { type: 'start', topic, scenario, entry: 'explore' })
  expect(start.status).toBe(200)
  const { data } = await start.json() as { data: { created: string; taskId: string } }
  const matter = (env as unknown as Env).MATTERS.getByName(data.created)
  const question = (task: string) => runInDurableObject(matter, (_, ctx) => ctx.storage.sql.exec(
    "SELECT message_id,text,slot,options_json FROM message WHERE task_id=? AND is_done=1 AND kind='question'", task).toArray()[0])
  await expect.poll(() => question(data.taskId), { timeout: 7000 }).toMatchObject({ slot: null })
  const first = (await question(data.taskId))!
  const path = '/matters/' + data.created + '/commands'
  const requestId = uuidv7()
  const command = { type: 'answer', question: first.text, text: answer, skip: false }
  vi.mocked(fakeCompletion).mockImplementation(spec => {
    const output = sampleOutput(spec) as A1Chat
    output.next_question.options = [
      { text: '暂时没有倾向', alone: true },
      { text: '其他（我自己说）', alone: true },
      { text: '我来说说自己的情况', alone: false },
      { text: '我想自己写', alone: false },
      { text: '以上都不是', alone: true },
    ]
    return completionFrames(spec, { ...output, understanding: 8, understanding_reason: '比较对象已具体',
      ledger_ops: [{op:'add_reason',slot:'',route_quote:'',route_id:'',label:'',detail:answer,quote:answer,
        source_message_id:(spec.state as {utteranceId:string}).utteranceId,condition:{label:'',values:[],effects:[]}}] })
  })
  const response = await post(path, command, requestId)
  expect(response.status).toBe(200)
  const receipt = (await response.json() as { data: { taskId: string; seq: number } }).data
  expect((await (await post(path, command, requestId)).json() as { data: object }).data).toEqual(receipt)
  await expect.poll(() => question(receipt.taskId), { timeout: 7000 }).toBeTruthy()
  expect((await question(receipt.taskId))!.slot).not.toBe('routes')
  expect(JSON.parse(String((await question(receipt.taskId))!.options_json)).items)
    .toEqual([{ text: '暂时没有倾向', alone: true }])
  await runInDurableObject(matter, (_, ctx) => {
    const sql = ctx.storage.sql
    expect(sql.exec('SELECT text,slot FROM message WHERE reply_to_message_id=?', first.message_id).toArray())
      .toEqual([{ text: answer, slot: null }])
    expect(sql.exec("SELECT text FROM lab_reason WHERE origin='user' AND status='active'").one().text).toBe(answer)
    expect(sql.exec("SELECT value_text FROM checklist_item WHERE slot='routes' AND status='confirmed'").toArray()).toEqual([])
    expect(sql.exec('SELECT COUNT(*) AS n FROM gen_task WHERE trigger_request_id=?', requestId).one().n).toBe(1)
  })
  for await (const event of matterEvents(cookie, data.created, receipt.seq)) {
    if (event.type !== 'patch' || event.set.understanding === undefined) continue
    expect(event.set).toMatchObject({ understanding: 8, known: { reason: answer } })
    break
  }
  for await (const event of matterEvents(cookie, data.created)) {
    expect(event).toMatchObject({ type: 'snapshot', matter: { understanding: 8, known: { topic, reason: answer } } })
    if (event.type === 'snapshot') expect(progress(event.matter)).toBe(8)
    break
  }
  expect((await post(path, command)).status).toBe(422)
  const second = (await question(receipt.taskId))!
  vi.mocked(fakeCompletion).mockImplementation(() => { throw Error('fake unavailable') })
  const skip = await post(path, { type: 'answer', question: second.text, text: '跳过', skip: true })
  expect(skip.status).toBe(200)
  const skipped = (await skip.json() as { data: { seq: number; taskId: string } }).data
  await expect.poll(() => runInDurableObject(matter, (_, ctx) => ctx.storage.sql.exec(
    "SELECT text FROM message WHERE task_id=? AND is_done=1", skipped.taskId).toArray()[0]?.text)).toBe('这一轮没想好，请重试。')
  for await (const event of matterEvents(cookie, data.created)) {
    if (event.type === 'snapshot') {
      expect(event.matter.understandingEnough).toBe(false)
      expect(progress(event.matter)).toBe(8)
      expect(event.matter.dialogue).toHaveLength(2)
      expect(event.matter.messages.at(-1)).toMatchObject({ kind: 'note', retry: true, done: true })
      expect(event.matter.messages.at(-1)?.slot).not.toBe('routes')
    }
    break
  }
  vi.mocked(fakeCompletion).mockImplementation(spec => completionFrames(spec, sampleOutput(spec)))
  const retry = await post(path, { type: 'continueChat' })
  expect(retry.status).toBe(200)
  const retryTask = (await retry.json() as { data: { taskId: string } }).data.taskId
  await expect.poll(() => question(retryTask), { timeout: 7000 }).toBeTruthy()
  // Two real answers have been sent. Restore 17 older rounds, then submit round 20 through HTTP.
  await runInDurableObject(matter, (_, ctx) => {
    const sql = ctx.storage.sql, earlier = Date.now() - 60_000
    for (let round = 0; round < 17; round++) {
      const id = uuidv7()
      sql.exec(`INSERT INTO message(message_id,matter_id,role,kind,text,slot,created_at,updated_at)
        VALUES(?,?,'ai','question','时间','deadline',?,?)`,id,data.created,earlier+round,earlier+round)
      sql.exec(`INSERT INTO message(message_id,matter_id,role,kind,text,slot,reply_to_message_id,created_at,updated_at)
        VALUES(?,?,'user','skip','跳过','deadline',?,?,?)`,uuidv7(),data.created,id,earlier+round,earlier+round)
    }
  })
  expect((await post(path, { type: 'continueChat' })).status).toBe(422)
  const previous = (await question(retryTask))!
  const last = { type: 'answer', question: previous.text, text: '跳过', skip: true }
  const twentieth = await post(path, last)
  expect(twentieth.status).toBe(200)
  const limit = (await twentieth.json() as { data: { taskId: string } }).data.taskId
  await expect.poll(async () => runInDurableObject(matter, (_, ctx) => ctx.storage.sql.exec(
    'SELECT kind,is_done FROM message WHERE task_id=?', limit).one()), { timeout: 7000 }).toEqual({ kind: 'limit', is_done: 1 })
  expect((await post(path, last)).status).toBe(422)
  const extra = uuidv7()
  const continuation = await post(path, { type: 'continueChat' }, extra)
  expect(continuation.status).toBe(200)
  expect((await post(path, { type: 'continueChat' }, extra)).status).toBe(200)
  await runInDurableObject(matter, (_, ctx) => {
    expect(ctx.storage.sql.exec('SELECT turn_allowance FROM matter_state').one().turn_allowance).toBe(40)
    expect(ctx.storage.sql.exec('SELECT COUNT(*) AS n FROM gen_task WHERE trigger_request_id=?', extra).one().n).toBe(1)
  })
}, 16_000)
