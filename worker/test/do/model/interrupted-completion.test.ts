import { env, exports } from 'cloudflare:workers'
import { abortAllDurableObjects, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TOOL_KINDS } from '@prism/shared'
import type { Env } from '../../../src/env'
import type { PiRunDO } from '../../../src/do/pi-run'
import type { RunSpec } from '../../../src/ai/attempt'
import { completionFrames, fakeCompletion, sampleOutput } from '../../../src/ai/fake'
import { uuidv7 } from '../../../src/lib/ids'
import { registerComparison } from './comparison-fixture'
import { matterEvents } from '../helpers/matter-events'

vi.mock('../../../src/ai/fake', { spy: true })
beforeEach(() => {
  vi.mocked(fakeCompletion).mockReset()
  vi.mocked(fakeCompletion).mockImplementation(spec => completionFrames(spec, sampleOutput(spec)))
})
afterEach(async () => {
  await abortAllDurableObjects()
  vi.restoreAllMocks()
})
const bindings = env as unknown as Env
const runs = bindings.PI_RUNS as DurableObjectNamespace<PiRunDO>
const metrics = () => bindings.METRICS.getByName('global')

// Send a complete, explicitly finished tool/JSON result, then stop before [DONE].
// The empty usage frame is an observation barrier, not fabricated zero usage.
function interrupted(spec: RunSpec, usage: 'known' | 'missing' | 'zero', output = sampleOutput(spec), finish = true) {
  const response = completionFrames(spec, output)
  return new Response(new ReadableStream({ async start(controller) {
    let wire = (await response.text()).replace('data: [DONE]\n\n', '')
    const frames = wire.split('\n\n').filter(Boolean).map(line => JSON.parse(line.slice(6)))
    if (!finish) frames.splice(frames.findIndex(frame => frame.choices[0]?.finish_reason), 1)
    const last = frames.at(-1)!
    if (usage === 'missing') last.usage = {}
    if (usage === 'zero') last.usage = { prompt_tokens: 0, prompt_cache_hit_tokens: 0, completion_tokens: 0 }
    wire = frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('')
    controller.enqueue(new TextEncoder().encode(wire))
  } }), { headers: { 'content-type': 'text/event-stream' } })
}

async function consumed(runId: string) {
  await expect.poll(() => runInDurableObject(runs.getByName(runId), (_, ctx) =>
    ctx.storage.kv.get('usage') !== undefined), { timeout: 5000 }).toBe(true)
  expect((await runs.getByName(runId).result()).status).toBe('running')
}

for (const usage of ['known', 'missing', 'zero'] as const) {
  it.each([
    ['career', '我在比较内部转产品和留在运营'],
    ['research', '我在比较问卷研究和公开数据分析'],
  ])(`AT03 %s 完整首问在尾帧前驱逐，${usage} usage 恢复不再发送`, async (scenario, topic) => {
    vi.mocked(fakeCompletion).mockImplementationOnce(spec => interrupted(spec, usage))
    const session = await exports.default.fetch('https://prism.test/api/session', { method: 'POST', body: '{}' })
    const cookie = session.headers.get('set-cookie')!.split(';')[0]
    const request = { requestId: uuidv7(), command: { type: 'start', topic, scenario, entry: 'explore' } }
    const post = () => exports.default.fetch('https://prism.test/api/commands', { method: 'POST',
      headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(request) })
    const response = await post()
    expect(response.status).toBe(200)
    const receipt = (await response.json() as { data: { created: string; taskId: string } }).data
    const matter = () => bindings.MATTERS.getByName(receipt.created)
    const attempts = () => runInDurableObject(matter(), (_, ctx) => ctx.storage.sql.exec(
      'SELECT run_id,status,runtime_purged_at FROM gen_run WHERE task_id=? ORDER BY attempt', receipt.taskId).toArray())
    await expect.poll(() => vi.mocked(fakeCompletion).mock.calls.length, { timeout: 5000 }).toBe(1)
    const spec = vi.mocked(fakeCompletion).mock.calls[0][0]
    await consumed(spec.runId)
    await abortAllDurableObjects()
    await runDurableObjectAlarm(matter())
    await expect.poll(attempts, { timeout: 5000 }).toEqual([
      { run_id: spec.runId, status: 'completed', runtime_purged_at: expect.any(Number) },
    ])
    expect(fakeCompletion).toHaveBeenCalledTimes(1)
    expect((await (await post()).json() as { data: object }).data).toEqual(receipt)
    await runInDurableObject(matter(), (_, ctx) => {
      expect(ctx.storage.sql.exec('SELECT status,attempt_count,output_count FROM gen_task WHERE task_id=?', receipt.taskId).one())
        .toEqual({ status: 'completed', attempt_count: 1, output_count: 1 })
      expect(ctx.storage.sql.exec('SELECT is_done,text FROM message WHERE task_id=?', receipt.taskId).toArray())
        .toEqual([{ is_done: 1, text: '关于「' + topic + '」，你正在比较哪些选项？' }])
    })
    await runInDurableObject(metrics(), (_, ctx) => {
      expect(ctx.storage.kv.get('sealed:' + spec.runId)).toBe(true)
      if (usage === 'missing') {
        expect(ctx.storage.kv.get('settle:' + spec.runId)).toBeUndefined()
        const reservation = ctx.storage.kv.get<{ reserveDate: string; reservedMicroCny: number; usage: object }>('reserve:' + spec.runId)!
        expect(reservation.usage).toEqual({ inputTokens: null, cachedInputTokens: null, outputTokens: null })
        expect(ctx.storage.kv.get<number>('budget:' + reservation.reserveDate + ':reserved')).toBeGreaterThanOrEqual(reservation.reservedMicroCny)
      } else expect(ctx.storage.kv.get('settle:' + spec.runId)).toMatchObject({ state: 'settled' })
      expect(ctx.storage.sql.exec('SELECT input_tokens,output_tokens,cost_micro_cny FROM turn_metric WHERE run_id=?', spec.runId).toArray())
        .toEqual([{ input_tokens: usage === 'missing' ? null : usage === 'zero' ? 0 : 80,
          output_tokens: usage === 'missing' ? null : usage === 'zero' ? 0 : 100,
          cost_micro_cny: usage === 'missing' ? null : usage === 'zero' ? 0 : expect.any(Number) }])
    })
    expect((await runs.getByName(spec.runId).result()).status).toBe('empty')
    expect((await runs.getByName(spec.runId).start(spec)).accepted).toBe(false)
    for await (const event of matterEvents(cookie, receipt.created)) {
      expect(event.type).toBe('snapshot')
      if (event.type === 'snapshot') expect(event.matter.messages.at(-1)).toMatchObject({ done: true, kind: 'question' })
      console.info('T03_RECOVERY_EVIDENCE ' + JSON.stringify({ scenario, usage, request, receipt,
        runs: await attempts(), sends: vi.mocked(fakeCompletion).mock.calls.length, event }))
      break
    }
  }, 15_000)
}

for (const format of ['tool', 'json'] as const) {
  it.each(TOOL_KINDS)(`AT03 ${format} %s 完整校验结果在驱逐后可读且只发送一次`, async kind => {
    vi.mocked(fakeCompletion).mockImplementation(spec => interrupted(spec, 'known'))
    const spec: RunSpec = { runId: uuidv7(), kind, format, instructions: '执行本轮验证。', promptVersion: kind + '.v1',
      manifest: { messages: ['msg'], nodes: ['claim'], materials: ['src'], references: [], profiles: [] },
      state: { scenario: 'research' }, task: '比较方案', ids: { candidates: ['candidate'], diffs: ['diff'] }, blocks: [
        { tag: 'user_said', id: 'msg', text: '我希望弄清科研方案所需的时间' },
        { tag: 'material', id: 'src', text: '预计招募需要两周' },
      ] }
    if (kind === 'A6') spec.comparison = (await registerComparison(spec)).grant
    const run = () => runs.getByName(spec.runId)
    expect((await run().start(spec)).accepted).toBe(true)
    await consumed(spec.runId)
    await abortAllDurableObjects()
    expect(await run().result()).toMatchObject({ status: 'done', output: sampleOutput(spec), reserved: true,
      usage: { inputTokens: 80, cachedInputTokens: 12, outputTokens: 100 } })
    expect((await run().start(spec)).accepted).toBe(false)
    expect(fakeCompletion).toHaveBeenCalledTimes(1)
    await run().purge()
    await abortAllDurableObjects()
    expect(await run().result()).toEqual({ status: 'empty' })
    expect((await run().start(spec)).accepted).toBe(false)
  }, 12_000)
}

it.each(['invalid', 'unfinished'] as const)('AT03 %s 输出驱逐后不能被恢复为成功', async fault => {
  vi.mocked(fakeCompletion).mockImplementation(spec => interrupted(spec, 'known',
    fault === 'invalid' ? { ...sampleOutput(spec), text: '推荐这个方案' } : sampleOutput(spec), fault !== 'unfinished'))
  const spec: RunSpec = { runId: uuidv7(), kind: 'A5', promptVersion: 'A5.v2', instructions: '解释情景。',
    state: {}, task: '解释', blocks: [], manifest: { messages: [], nodes: [], materials: [], references: [], profiles: [] } }
  const run = () => runs.getByName(spec.runId)
  await run().start(spec)
  await consumed(spec.runId)
  await abortAllDurableObjects()
  expect((await run().result()).status).not.toBe('done')
  expect((await run().start(spec)).accepted).toBe(false)
  expect(fakeCompletion).toHaveBeenCalledTimes(1)
  await run().purge()
}, 12_000)

for (const format of ['tool', 'json'] as const) {
  it.each(['disconnect', 'extra_output'] as const)(`AT03 ${format} 完整结果后的 %s 按传输或协议错误处理`, async fault => {
    let tail!: ReadableStreamDefaultController<Uint8Array>
    vi.mocked(fakeCompletion).mockImplementation(spec => new Response(new ReadableStream({ async start(controller) {
      tail = controller
      controller.enqueue(new TextEncoder().encode((await completionFrames(spec, sampleOutput(spec)).text()).replace('data: [DONE]\n\n', '')))
    } }), { headers: { 'content-type': 'text/event-stream' } }))
    const spec: RunSpec = { runId: uuidv7(), kind: 'A5', format, promptVersion: 'A5.v2', instructions: '解释情景。',
      state: {}, task: '解释', blocks: [], manifest: { messages: [], nodes: [], materials: [], references: [], profiles: [] } }
    const run = () => runs.getByName(spec.runId)
    await run().start(spec)
    await consumed(spec.runId)
    await runInDurableObject(run(), () => {
      if (fault === 'disconnect') tail.error(Error('fixture_tail_disconnect'))
      else {
        tail.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'extra' } }] }) + '\n\ndata: [DONE]\n\n'))
        tail.close()
      }
    })
    await expect.poll(async () => (await run().result()).status, { timeout: 5000 }).not.toBe('running')
    expect(await run().result()).toMatchObject(fault === 'disconnect'
      ? { status: 'done', output: sampleOutput(spec) }
      : { status: 'failed', code: 'MODEL_OUTPUT_INVALID' })
    expect(fakeCompletion).toHaveBeenCalledTimes(1)
    await run().purge()
  }, 12_000)
}
