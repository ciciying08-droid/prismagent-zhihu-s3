import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { expect, it, vi } from 'vitest'
import { completionFrames, fakeCompletion, sampleOutput } from '../../../src/ai/fake'
import { A1_CHAT_VERSION } from '../../../src/ai/prompts/a1-chat'
import { uuidv7 } from '../../../src/lib/ids'
import type { Env } from '../../../src/env'

vi.mock('../../../src/ai/fake', { spy: true })

const bindings = env as unknown as Env
it.each([['career','我在比较产品和研发方向'], ['research','我在比较读研和进实验室']])(
  'AT03 start 经事项事务生成一次首问并结算：%s', async (scenario, topic) => {
    vi.mocked(fakeCompletion).mockImplementationOnce(spec => completionFrames(spec, {
      ...sampleOutput(spec), notes: [{ slot: 'reason', value: '未经确认的猜测', source_message_id: 'missing', status: 'answered' }],
    }))
    const session = await exports.default.fetch('https://prism.test/api/session', { method: 'POST', body: '{}' })
    const cookie = session.headers.get('set-cookie')!.split(';')[0]
    const requestId = uuidv7()
    const start = async () => {
      const response = await exports.default.fetch('https://prism.test/api/commands', {
        method: 'POST', headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ requestId, command: { type: 'start', topic, scenario, entry: 'explore' } }),
      })
      expect(response.status).toBe(200)
      return (await response.json() as { data: { created: string; taskId: string } }).data
    }
    const receipt = await start()
    expect(receipt.taskId).toMatch(/^[a-f0-9-]{36}$/)
    expect(await start()).toEqual(receipt)
    const matter = bindings.MATTERS.getByName(receipt.created)
    const runs = () => runInDurableObject(matter, (_, ctx) => ctx.storage.sql.exec(
      'SELECT status, run_id, runtime_purged_at FROM gen_run WHERE task_id = ?', receipt.taskId).toArray())
    await expect.poll(runs, { timeout: 8000 }).toEqual([
      { status: 'completed', run_id: expect.any(String), runtime_purged_at: expect.any(Number) },
    ])
    await runInDurableObject(matter, (_, ctx) => {
      const rows = ctx.storage.sql.exec('SELECT text,is_done,kind FROM message WHERE task_id = ?', receipt.taskId).toArray()
      expect(rows).toEqual([{ text: expect.stringContaining(topic), is_done: 1, kind: 'question' }])
      const events = ctx.storage.sql.exec('SELECT event_type FROM event_log ORDER BY seq').toArray().map(x => x.event_type)
      expect(events).not.toContain('text')
      expect(events).toContain('message')
    })
    const runId = String((await runs())[0].run_id)
    await runInDurableObject(bindings.METRICS.getByName('global'), (_, ctx) => {
      expect(ctx.storage.kv.get('settle:' + runId)).toMatchObject({ state: 'settled' })
      expect(ctx.storage.sql.exec('SELECT input_tokens, output_tokens, prompt_version, issue_codes FROM turn_metric WHERE run_id = ?', runId).one())
        .toEqual({ input_tokens: 80, output_tokens: 100, prompt_version: A1_CHAT_VERSION, issue_codes: 'notes.source_message_id:unknown_id' })
    })
  })
