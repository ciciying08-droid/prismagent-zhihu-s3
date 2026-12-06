import { abortAllDurableObjects, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import type { Env } from '../../../src/env'
import { beforeEach, expect, it, vi } from 'vitest'
import type { A1 } from '@prism/shared'
import { completionFrames, fakeCompletion, sampleOutput } from '../../../src/ai/fake'
import { uuidv7 } from '../../../src/lib/ids'
import { matterEvents } from '../helpers/matter-events'
import { accepted, openMatter, scenes } from './context-fixture'

vi.mock('../../../src/ai/fake', { spy: true })
beforeEach(() => { vi.mocked(fakeCompletion).mockReset().mockImplementation(spec => completionFrames(spec, sampleOutput(spec))) })

async function seed(f: Awaited<ReturnType<typeof openMatter>>, label: string) {
  const condition = uuidv7(), reason = uuidv7()
  await runInDurableObject(f.stub, (_, ctx) => {
    ctx.storage.sql.exec(`INSERT INTO lab_condition(condition_id,matter_id,label,value_a,value_b,in_lab,origin,sort_order,created_at,updated_at)
      VALUES(?,?,?,'已有','尚无',0,'user',0,1,1)`, condition, f.id, label)
    ctx.storage.sql.exec(`INSERT INTO strata_node(node_id,matter_id,kind,depth,origin,said,text,status,created_at,updated_at)
      VALUES(?,?,'cause','surface','user','reason','看重稳定','accepted',1,1)`, reason, f.id)
  })
  return { condition, reason }
}

it.each(scenes)('AT06 $scenario 助手和普通问答均可提交本轮事实更正，重放一次', async scene => {
  const f = await openMatter(scene), { condition } = await seed(f, scene.label)
  const command = { type: 'assist', mode: 'fact', place: 'lab', text: scene.said }
  let value = 1
  vi.mocked(fakeCompletion).mockClear().mockImplementation(spec => completionFrames(spec, {
    ...sampleOutput(spec), utterance_kind: 'fact_correction', correction: { condition_id: condition, value, quote: scene.said },
  }))
  const requestId = uuidv7(), http = await accepted(await f.post(command, requestId))
  expect((await accepted(await f.post(command, requestId))).data).toEqual(http.data)
  await f.wait(http.data.taskId)
  const after = await f.snapshot()
  expect(after.facts[condition]).toMatchObject({ verified: 1, revision: 2 })
  expect(after.dialogue).toHaveLength(0)
  const user = after.messages.find(m => m.text === scene.said)!
  expect(user).toMatchObject({ role: 'user', via: 'assistant', assistMode: 'fact', place: 'lab' })
  const corrections = () => runInDurableObject(f.stub, (_, ctx) => ctx.storage.sql.exec(
    'SELECT via,source_message_id,new_value FROM fact_correction ORDER BY rowid').toArray())
  expect(await corrections()).toEqual([{ via: 'assistant', source_message_id: user.id, new_value: 1 }])
  expect(fakeCompletion).toHaveBeenCalledTimes(1)
  for await (const frame of matterEvents(f.cookie, f.id, http.data.seq)) {
    if (frame.type === 'patch' && frame.set.facts) {
      expect(frame.set.facts[condition]).toMatchObject({ verified: 1, revision: 2 })
      console.info('T06_CONTEXT ' + JSON.stringify({ scenario: scene.scenario, request: { requestId, command }, http, sse: frame }))
      break
    }
    expect(frame.seq).toBeLessThan(after.seq)
  }
  value = 0
  const q = after.messages.filter(m => m.kind === 'question').at(-1)!
  const next = await accepted(await f.post({ type: 'answer', slot: q.slot, question: q.text, skip: false, text: '更新：' + scene.said }))
  await f.wait(next.data.taskId)
  expect((await f.snapshot()).facts[condition]).toMatchObject({ verified: 0, revision: 3 })
  expect(await corrections()).toHaveLength(2)
})

it.each(scenes)('AT06 $scenario 偏好保留待确认卡，坚持原决定仅记录，原理由受保护', async scene => {
  const f = await openMatter(scene), { reason } = await seed(f, scene.label)
  const command = { type: 'assist', place: 'board', mode: 'fact', text: '现在优先考虑' + scene.label }
  vi.mocked(fakeCompletion).mockImplementation(spec => completionFrames(spec, { ...sampleOutput(spec),
    utterance_kind: 'preference_change', pending_change: { from_reason_id: reason, to_text: command.text, quote: command.text } }))
  const pref = await accepted(await f.post(command))
  await f.wait(pref.data.taskId)
  const proposed = await f.snapshot()
  expect(proposed.clues).toMatchObject([{ id: reason, text: '看重稳定', status: '已认可' }])
  expect(proposed.pendingChanges).toMatchObject([{ fromNodeId: reason, toText: command.text, quote: command.text }])
  expect(proposed.messages.at(-1)).toMatchObject({ kind: 'note', role: 'ai', place: 'board', via: 'assistant', assistMode: 'fact' })
  vi.mocked(fakeCompletion).mockImplementation(spec => completionFrames(spec, { ...sampleOutput(spec), utterance_kind: 'keep_decision' }))
  const keep = await accepted(await f.post({ ...command, text: '我还是维持原决定' }))
  await f.wait(keep.data.taskId)
  const after = await f.snapshot()
  expect(after.pendingChanges).toEqual(proposed.pendingChanges)
  expect(after.clues).toEqual(proposed.clues)
  expect(after.messages.at(-1)).toMatchObject({ kind: 'note', place: 'board', text: expect.stringContaining('已记录') })
})

const invalid = ['历史引句','未知条件','无更正值','模型失败','其他分类'] as const
it.each(scenes.flatMap(scene => invalid.map(mode => ({ ...scene, mode }))))('AT06 $scenario $mode 从当前用户消息生成补充线索', async scene => {
  const f = await openMatter(scene), { condition } = await seed(f, scene.label)
  vi.mocked(fakeCompletion).mockImplementation(spec => {
    if (scene.mode === '模型失败') throw Error('fake unavailable')
    return completionFrames(spec, { ...sampleOutput(spec),
      utterance_kind: scene.mode === '其他分类' ? 'unrelated' : 'fact_correction',
      correction: { condition_id: scene.mode === '未知条件' ? uuidv7() : condition,
        value: scene.mode === '无更正值' ? -1 : 1, quote: scene.mode === '历史引句' ? scene.topic : scene.said } })
  })
  const receipt = await accepted(await f.post({ type: 'assist', mode: 'fact', place: 'board', text: scene.said }))
  await f.wait(receipt.data.taskId)
  const after = await f.snapshot()
  expect(after.facts).toEqual({})
  expect(after.corrections ?? []).toHaveLength(0)
  expect(after.clues.filter(c => c.text === scene.said)).toMatchObject([{ kind: '可能原因', source: 'user', quote: scene.said }])
  expect(after.generating).toBe(false)
})

it.each(scenes)('AT06 $scenario 在途分类不能覆盖较新的条件或理由修订', async scene => {
  const f = await openMatter(scene), { condition, reason } = await seed(f, scene.label)
  for (const kind of ['fact_correction','preference_change'] as const) {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    vi.mocked(fakeCompletion).mockClear().mockImplementation(spec => {
      const output = sampleOutput(spec) as A1
      output.utterance_kind = kind
      if (kind === 'fact_correction') output.correction = { condition_id: condition, value: 1, quote: scene.said }
      else output.pending_change = { from_reason_id: reason, to_text: scene.said, quote: scene.said }
      const frames = completionFrames(spec, output)
      return new Response(new ReadableStream({ async start(controller) {
        await gate
        controller.enqueue(new Uint8Array(await frames.arrayBuffer()))
        controller.close()
      } }), { headers: { 'content-type': 'text/event-stream' } })
    })
    try {
      const receipt = await accepted(await f.post({ type: 'assist', mode: 'fact', place: 'lab', text: scene.said }))
      await expect.poll(() => vi.mocked(fakeCompletion).mock.calls.length).toBe(1)
      if (kind === 'fact_correction') await accepted(await f.post({ type: 'correct', condition, value: 0 }, uuidv7(), 1))
      else await runInDurableObject(f.stub, (_, ctx) => {
        ctx.storage.sql.exec("UPDATE strata_node SET text='已有新理由',revision=revision+1 WHERE node_id=?", reason)
      })
      release()
      await f.wait(receipt.data.taskId)
      const after = await f.snapshot()
      expect(after.facts[condition]).toMatchObject({ verified: 0, revision: 2 })
      expect(after.pendingChanges ?? []).toHaveLength(0)
    } finally { release() }
  }
}, 20_000)

it.each(scenes)('AT06 $scenario 假上游按本事项条件、当前理由走公开分类', async scene => {
  const f = await openMatter(scene), { condition } = await seed(f, scene.label)
  for (const text of [scene.label + '：尚无', '我的理由从「看重稳定」改为「更重视反馈」', '我维持原决定']) {
    const receipt = await accepted(await f.post({ type: 'assist', mode: 'fact', place: 'board', text }))
    await f.wait(receipt.data.taskId)
  }
  const after = await f.snapshot()
  expect(after.facts[condition]).toMatchObject({ verified: 1 })
  expect(after.pendingChanges).toMatchObject([{ fromText: '看重稳定', toText: '更重视反馈', quote: '更重视反馈' }])
  expect(after.messages.at(-1)).toMatchObject({ text: '已记录你维持原决定。', via: 'assistant' })
})

it.each(scenes)('AT06 $scenario 完整分类提交在尾帧前驱逐，恢复时复核原修订', async scene => {
  const f = await openMatter(scene), { condition } = await seed(f, scene.label)
  const bindings = env as unknown as Env
  vi.mocked(fakeCompletion).mockClear().mockImplementation(spec => {
    const response = completionFrames(spec, { ...sampleOutput(spec), utterance_kind: 'fact_correction',
      correction: { condition_id: condition, value: 1, quote: scene.said } })
    return new Response(new ReadableStream({ async start(controller) {
      const wire = (await response.text()).replace('data: [DONE]\n\n', '')
      controller.enqueue(new TextEncoder().encode(wire))
    } }), { headers: { 'content-type': 'text/event-stream' } })
  })
  const command = { type: 'assist', mode: 'fact', place: 'lab', text: scene.said }, requestId = uuidv7()
  const receipt = await accepted(await f.post(command, requestId))
  await expect.poll(() => vi.mocked(fakeCompletion).mock.calls.length).toBe(1)
  const runId = vi.mocked(fakeCompletion).mock.calls[0][0].runId
  await expect.poll(() => runInDurableObject(bindings.PI_RUNS.getByName(runId), (_, ctx) =>
    ctx.storage.kv.get('submission') !== undefined), { timeout: 5000 }).toBe(true)
  if (scene.scenario === 'research') await accepted(await f.post({ type: 'correct', condition, value: 0 }, uuidv7(), 1))
  await abortAllDurableObjects()
  const matter = bindings.MATTERS.getByName(f.id)
  await runDurableObjectAlarm(matter)
  await expect.poll(() => runInDurableObject(matter, (_, ctx) => ctx.storage.sql.exec(
    'SELECT runtime_purged_at FROM gen_run WHERE run_id=?', runId).one().runtime_purged_at), { timeout: 8000 }).toEqual(expect.any(Number))
  expect((await accepted(await f.post(command, requestId))).data).toEqual(receipt.data)
  const after = await f.snapshot()
  expect(after.facts[condition]).toMatchObject({ verified: scene.scenario === 'career' ? 1 : 0, revision: 2 })
  expect(after.corrections).toHaveLength(1)
  expect(after.generating).toBe(false)
  expect(await runInDurableObject(matter, (_, ctx) => ctx.storage.kv.get('classification:' + receipt.data.taskId))).toBeUndefined()
  expect(fakeCompletion).toHaveBeenCalledTimes(1)
}, 15_000)


it('归一化相同的补充线索只保留第一个节点，完整消息仍保留', async () => {
  const f = await openMatter(scenes[0])
  vi.mocked(fakeCompletion).mockImplementation(spec => completionFrames(spec, {
    ...sampleOutput(spec), utterance_kind: 'add_clue',
  }))
  const inputs = ['每周投入 Ａ 1.5 小时。', '每周投入 a　1.5 小时!', '每周投入 A 15 小时。']
  for (const text of inputs) {
    const receipt = await accepted(await f.post({ type: 'assist', mode: 'fact', place: 'board', text }))
    await f.wait(receipt.data.taskId)
  }
  const after = await f.snapshot()
  expect(after.clues.filter(clue => clue.source === 'user').map(clue => [clue.text, clue.quote]))
    .toEqual([inputs[0], inputs[2]].map(text => [text, text]))
  expect(after.messages.filter(message => message.via === 'assistant' && message.role === 'user').map(message => message.text))
    .toEqual(inputs)
})
