import { expect, it, vi } from 'vitest'
import { progress } from '@prism/shared/domain/rules'
import { completionFrames, fakeCompletion, sampleOutput } from '../../../src/ai/fake'
import { accepted, openMatter, scenes } from './context-fixture'

vi.mock('../../../src/ai/fake', { spy: true })
it.each(scenes)('AT06 $scenario A1 评分最多上涨 20，模糊或矛盾时可大幅下降', async scene => {
  vi.mocked(fakeCompletion).mockImplementation(spec => completionFrames(spec, { ...sampleOutput(spec), understanding: 99 }))
  const f = await openMatter(scene)
  const initial = progress(await f.snapshot())
  expect(initial).toBe(20)
  for (const [input, proposed, score, reason] of [
    ['我优先考虑有专人指导的方向', 95, initial + 20, '已说明优先考虑的条件'],
    ['我只有两个月准备时间', 100, initial + 40, '已说明准备时间'],
    ['也许吧，什么都可以', 16, 16, '本轮回答模糊，具体条件仍待澄清'],
    ['我其实想撤回刚才关于准备时间的说法', 4, 4, '本轮回答推翻了先前的时间限制'],
    ['暂时跳过', 101, 4, '越界输出应回退到上一轮'],
  ] as const) {
    const q = (await f.snapshot()).messages.at(-1)!
    vi.mocked(fakeCompletion).mockImplementation(spec => {
      expect((spec.state as { understanding: number }).understanding).toBe(
        ({95: initial, 100: initial + 20, 16: initial + 40, 4: 16, 101: 4})[proposed])
      return completionFrames(spec, {
        ...sampleOutput(spec), understanding: proposed, understanding_reason: reason,
        next_question: { slot: 'none', title: '能再具体一点吗？', why: '', multi: false, options: [] },
      })
    })
    const receipt = await accepted(await f.post({ type: 'answer', question: q.text, slot: q.slot, text: input, skip: proposed === 101 }))
    await f.wait(receipt.data.taskId)
    const after = await f.snapshot()
    expect(progress(after)).toBe(score)
    if (proposed <= 100) expect(after.understandingReason).toBe(reason)
    expect(after.messages.at(-1)).toMatchObject(proposed <= 100 ? { kind: 'question', done: true } : { kind: 'note', retry: true, done: true })
  }
}, 20_000)

it('改写主张后，在途指定追问不能恢复旧主张的评分或 enough', async () => {
  vi.mocked(fakeCompletion).mockImplementation(spec => completionFrames(spec, sampleOutput(spec)))
  const f = await openMatter(scenes[0])
  const before = await f.snapshot()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  vi.mocked(fakeCompletion).mockClear()
  vi.mocked(fakeCompletion).mockImplementation(spec => {
    const result = completionFrames(spec, { ...sampleOutput(spec), understanding: 99 })
    return new Response(new ReadableStream({ async start(controller) {
      await gate
      controller.enqueue(new Uint8Array(await result.arrayBuffer()))
      controller.close()
    } }), { headers: result.headers })
  })
  try {
    const question = await accepted(await f.post({ type: 'askSlot', slot: 'deadline' }))
    await expect.poll(() => vi.mocked(fakeCompletion).mock.calls.length).toBe(1)
    await accepted(await f.post({ type: 'editClaim', changeType: 'decision', text: '这次要比较读研和先工作' }, undefined, before.topicRevision))
    release()
    await f.wait(question.data.taskId)
    expect(await f.snapshot()).toMatchObject({
      understanding: before.understanding, understandingReason: '', understandingEnough: false,
    })
  } finally { release() }
})
