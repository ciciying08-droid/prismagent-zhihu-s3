import { env } from 'cloudflare:workers'
import { runInDurableObject, evictDurableObject } from 'cloudflare:test'
import { expect, it, vi } from 'vitest'
import type { A1Chat } from '@prism/shared'
import { uuidv7 } from '../../../src/lib/ids'
import type { Env } from '../../../src/env'
import type { PiRunDO } from '../../../src/do/pi-run'
import type { MetricsDO } from '../../../src/do/metrics'
import type { MatterDO } from '../../../src/do/matter'
import { ensureSchema } from '../../../src/store/schema'
import { completionFrames, fakeCompletion, sampleOutput } from '../../../src/ai/fake'
import { retryGuidance } from '../../../src/ai/retry-guidance'
import { accepted, openMatter } from '../dialogue/context-fixture'
import { matterEvents } from '../helpers/matter-events'

vi.mock('../../../src/ai/fake', { spy: true })

const bindings = env as unknown as Env
const matters = bindings.MATTERS as DurableObjectNamespace<MatterDO>
const runs = bindings.PI_RUNS as DurableObjectNamespace<PiRunDO>

it.each(['uncertain','MODEL_OUTPUT_INVALID','RATE_LIMITED','401'])('AT03 从旧尝试 %s 恢复，先核对并封存旧 run', async reason => {
  const matterId = uuidv7(), userId = uuidv7(), taskId = uuidv7(), old = uuidv7(), target = uuidv7()
  const matter = matters.getByName(matterId)
  await (bindings.METRICS as DurableObjectNamespace<MetricsDO>).getByName('global').initVisitorBoundary(userId, Date.now())
  // Persist an interrupted attempt and a partially delivered title; recover via the normal alarm entry point.
  await runInDurableObject(matter, (_, state) => {
    const sql = state.storage.sql
    const now = Date.now()
    ensureSchema(sql, now, work => state.storage.transactionSync(work))
    state.storage.transactionSync(() => {
      sql.exec("INSERT INTO matter_state(matter_id,user_id,topic,original_topic,scenario,created_at,updated_at) VALUES(?,?,'研究方向','研究方向','research',?,?)", matterId, userId, now, now)
      sql.exec("INSERT INTO checklist_item(matter_id,slot,value_text,status,origin,updated_at) VALUES(?,'topic','研究方向','confirmed','start',?)", matterId, now)
      sql.exec(`INSERT INTO gen_task(task_id,matter_id,user_id,call_kind,purpose,target_id,status,attempt_count,max_attempts,deadline_at,created_at,updated_at)
        VALUES(?,?,?,'A1','ask_next',?,'running',1,2,?,?,?)`, taskId,matterId,userId,target,now+20000,now,now)
      sql.exec(`INSERT INTO gen_run(run_id,task_id,attempt,model_name,prompt_version,schema_version,status,started_at)
        VALUES(?,?,1,'deepseek-flash','A1.v1','1','running',?)`,old,taskId,now)
      sql.exec("INSERT INTO message(message_id,matter_id,task_id,role,kind,text,is_done,created_at,updated_at) VALUES(?,?,?,'ai','question','半个问题',0,?,?)",
        target,matterId,taskId,now,now)
    })
  })
  const oldRun = runs.getByName(old)
  await runInDurableObject(oldRun, (_, state) => {
    state.storage.kv.put('admitted', true)
    state.storage.kv.put('recovery-owner', { userId, epoch: 0 })
    if (reason !== 'uncertain') state.storage.kv.put('result', { status:'failed', code: reason === '401' ? 'UPSTREAM_ERROR' : reason,
      retryable: reason === 'MODEL_OUTPUT_INVALID', reserved:false, usage:{}, issues:['claim.quote: not_verbatim'] })
  })
  await evictDurableObject(oldRun)
  await runInDurableObject(matter, instance => instance.alarm())
  const retry = reason === 'uncertain' || reason === 'MODEL_OUTPUT_INVALID'
  const rows = () => runInDurableObject(matter, (_, state) => state.storage.sql.exec(
    'SELECT run_id,status,runtime_purged_at FROM gen_run ORDER BY attempt').toArray())
  await expect.poll(async () => (await rows()).filter(r => r.runtime_purged_at !== null).length, { timeout: 8000 }).toBe(retry ? 2 : 1)
  expect((await rows()).map(r => r.status)).toEqual(retry ? [reason === 'uncertain' ? 'uncertain' : 'failed','completed'] : ['failed'])
  expect((await oldRun.result()).status).toBe('empty')
  await runInDurableObject(matter, (_, state) => {
    const messages = state.storage.sql.exec('SELECT text,is_done FROM message WHERE task_id=?', taskId).toArray()
    expect(messages).toEqual([{ text: retry ? '关于「研究方向」，你正在比较哪些选项？' : '这一轮没想好，请重试。', is_done: 1 }])
    const published = state.storage.sql.exec(`SELECT json_extract(payload_json, '$.message.text') AS text
      FROM event_log WHERE event_type='message' AND json_extract(payload_json, '$.message.id')=? ORDER BY seq`, target).toArray()
    expect(published).toEqual(retry ? [{ text: '' }, { text: messages[0].text }] : [{ text: messages[0].text }])
  })
  await runInDurableObject(bindings.METRICS.getByName('global'), (_, state) => {
    expect(state.storage.kv.get('sealed:' + old)).toBe(true)
    expect(state.storage.kv.get('reserve:' + old)).toBeUndefined()
  })
})

it('AT03 模型截断后重试附中文指令并记录分类错误', async () => {
  const fake = vi.mocked(fakeCompletion)
  fake.mockImplementationOnce(spec => new Response(new ReadableStream({ async start(controller) {
    const complete = await completionFrames(spec, sampleOutput(spec)).text()
    const length = complete.replace(/"finish_reason":"(?:tool_calls|stop)"/, '"finish_reason":"length"')
    controller.enqueue(new TextEncoder().encode(length))
    controller.close()
  } }), { headers: { 'Content-Type': 'text/event-stream' } }))
  const before = fake.mock.calls.length
  const f = await openMatter({ scenario: 'research', topic: '先收集资料还是先写草稿' })
  const calls = fake.mock.calls.slice(before).map(([spec]) => spec)
  expect(calls).toHaveLength(2)
  expect(calls[0].task).not.toContain('上次被截断')
  expect(calls[1].task).toContain('请调用 ask_user')
  await runInDurableObject(bindings.METRICS.getByName('global'), (_, ctx) => {
    expect(ctx.storage.sql.exec('SELECT error_code,issue_codes,output_tokens FROM turn_metric WHERE run_id=?', calls[0].runId).one())
      .toEqual({ error_code: 'MODEL_OUTPUT_INVALID', issue_codes: 'output:truncated', output_tokens: 100 })
  })
  expect((await f.snapshot()).messages.at(-1)).toMatchObject({ done: true, kind: 'question' })
})

it('追问截断后重试，只发布下一次成功的问题', async () => {
  const f = await openMatter({ scenario: 'research', topic: '选择论文方向' })
  const before = await f.snapshot()
  const draft = '你有多少空闲时间？'
  const final = '你现在能拿到哪些资料？'
  const fake = vi.mocked(fakeCompletion)
  fake.mockImplementationOnce(spec => new Response(new ReadableStream({ async start(controller) {
    const output = sampleOutput(spec) as A1Chat
    output.next_question.title = draft
    const wire = await completionFrames(spec, output).text()
    controller.enqueue(new TextEncoder().encode(wire.replace('"finish_reason":"tool_calls"', '"finish_reason":"length"')))
    controller.close()
  } }), { headers: { 'Content-Type': 'text/event-stream' } }))
  fake.mockImplementationOnce(spec => {
    const output = sampleOutput(spec) as A1Chat
    output.next_question.title = final
    return completionFrames(spec, output)
  })
  const answer = await accepted(await f.post({ type: 'answer', question: before.messages.at(-1)!.text,
    text: '先看有没有公开数据', skip: false }))
  await f.wait(answer.data.taskId)
  const after = await f.snapshot()
  const question = after.messages.at(-1)!
  expect(question).toMatchObject({ text: final, done: true })
  const published: string[] = []
  for await (const event of matterEvents(f.cookie, f.id, answer.data.seq)) {
    if (event.type === 'text' && event.message === question.id) published.push(event.chunk)
    if (event.type === 'message' && event.message.id === question.id) published.push(event.message.text)
    if (event.seq >= after.seq) break
  }
  expect(published).toEqual(['', final])
})

it('A1 和 A5 的重试提示指出应修改的项目', () => {
  expect(retryGuidance('A1', ['next_question.slot: invalid_dependency', 'claim.quote: not_verbatim'], 'reason'))
    .toContain('next_question.slot 必须是 requestedSlot。')
  expect(retryGuidance('A1', ['slot_updates[0].quote: not_verbatim']))
    .toContain('quote 只能逐字摘自 utteranceId 那条消息')
  expect(retryGuidance('A5', ['text: forbidden_wording'])).toContain('否定句里也不要用')
})
