import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { A1_CHAT_TOOL, MODEL_TOOL_DEFINITIONS, type A1Chat } from '@prism/shared'
import type { RunSpec } from '../../../src/ai/attempt'
import { completionFrames } from '../../../src/ai/fake'
import type { PiRunDO } from '../../../src/do/pi-run'
import type { Env } from '../../../src/env'
import { uuidv7 } from '../../../src/lib/ids'

const bindings = env as unknown as Env
const topic = '比较两个科研选题'
const key = 'local-fixture-only-key'
const usage = { inputTokens: 80, cachedInputTokens: 12, outputTokens: 100 }
const output: A1Chat = {
  next_question: { slot:'none',title: '你希望比较哪两个科研选题？', why: '先确认备选题目。',
    multi: true, options: [{ text: '问卷', alone: false }, { text: '访谈', alone: false }] },
  ledger_ops: [], utterance_kind: 'answer', notes: [], reflection: '', understanding: 0,
  understanding_reason: '还需了解处境。', search_queries: [],
  correction: { condition_id: '', value: -1, quote: '' }, pending_change: { from_reason_id: '', to_text: '', quote: '' },
}
const spec = {
  kind: 'A1', chat: true, runId: 'fixture', promptVersion: 'A1.v1', task: topic, instructions: 'test', state: {},
  manifest: { materials: [], messages: [], profiles: [], references: [], nodes: [] }, blocks: [],
} satisfies RunSpec

afterEach(() => vi.unstubAllGlobals())

const post = (path: string, body: unknown, cookie = '') => exports.default.fetch('https://prism.test/api/' + path, {
  method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
})

async function configurePersonal(mode: 'live' | 'fake' = 'live') {
  const session = await post('session', {})
  const cookie = session.headers.get('set-cookie')!.split(';')[0]
  const { data: { userId } } = await session.json() as { data: { userId: string } }
  const visitor = bindings.VISITORS.getByName(userId)
  await runInDurableObject(visitor, (instance, ctx) => {
    const settings = (instance as unknown as { env: Env }).env
    settings.MODEL_MODE = mode
    settings.DEEPSEEK_API_KEY = 'fixture-team-key'
    settings.MODEL_CREDENTIAL_KEY = btoa('01234567890123456789012345678901')
    ctx.storage.kv.put('model-access:free-count', 2)
  })
  const config = { protocol: 'chat', baseUrl: 'https://api.deepseek.com/v1', model: 'ignored-legacy-name', key }
  const saved = await post('me/model-settings', { requestId: uuidv7(), revision: 0, config }, cookie)
  expect(saved.status).toBe(200)
  return { cookie, userId, visitor }
}

async function expectPersonalRequest(request: Request, init?: RequestInit) {
  expect(request.url).toBe('https://api.deepseek.com/beta/chat/completions')
  expect(init?.redirect ?? request.redirect).toBe('manual')
  expect(request.headers.get('authorization')).toBe('Bearer ' + key)
  const body = await request.text()
  expect(body).toContain(topic)
  expect(body).not.toContain(key)
  return JSON.parse(body)
}

it.each([200, 401, 403])('uses the personal key in the default A1 chat flow (upstream HTTP %i)', async status => {
  const { cookie } = await configurePersonal()
  const outbound = vi.fn(async (request: Request, init?: RequestInit) => {
    expect(await expectPersonalRequest(request, init)).toMatchObject({
      model: 'deepseek-flash',
      max_tokens: 8000,
      stream: true,
      thinking: { type: 'enabled' },
      tool_choice: 'auto',
      tools: [{ function: { name: A1_CHAT_TOOL.name, strict: true } }],
    })
    return status === 200 ? completionFrames(spec, output) : Response.json({ error: { message: key } }, { status })
  })
  vi.stubGlobal('fetch', outbound)

  const start = await post('commands', { requestId: uuidv7(), command: { type: 'start', topic, scenario: 'research' } }, cookie)
  expect(start.status).toBe(200)
  const { data: { created, taskId } } = await start.json() as { data: { created: string; taskId: string } }
  const matter = bindings.MATTERS.getByName(created)
  const runs = () => runInDurableObject(matter, (_, ctx) => ctx.storage.sql.exec(
    'SELECT run_id, model_name, status, error_code, runtime_purged_at FROM gen_run WHERE task_id=?', taskId).toArray())
  await expect.poll(runs, { timeout: 6500 }).toEqual([{
    run_id: expect.any(String), model_name: 'personal-api', status: status === 200 ? 'completed' : 'failed',
    error_code: status === 200 ? null : 'UPSTREAM_ERROR', runtime_purged_at: expect.any(Number),
  }])
  expect(outbound).toHaveBeenCalledTimes(1)
  if (status === 200) await runInDurableObject(matter, (_, ctx) => {
    expect(ctx.storage.sql.exec('SELECT text,is_done FROM message WHERE task_id=?', taskId).one())
      .toEqual({ text: output.next_question.title, is_done: 1 })
  })
  const runId = String((await runs())[0].run_id)
  await runInDurableObject(bindings.METRICS.getByName('global'), (_, ctx) => {
    expect(ctx.storage.kv.get('reserve:' + runId)).toBeUndefined()
    expect(ctx.storage.kv.get('settle:' + runId)).toBeUndefined()
    expect(ctx.storage.sql.exec('SELECT input_tokens,output_tokens,cost_micro_cny FROM turn_metric WHERE run_id=?', runId).one())
      .toEqual({ input_tokens: status === 200 ? usage.inputTokens : null,
        output_tokens: status === 200 ? usage.outputTokens : null, cost_micro_cny: 0 })
  })
}, 20000)

it.each([
  { mode: 'live', status: 200 },
  { mode: 'live', status: 401 },
  { mode: 'fake', status: 200 },
] as const)('uses the default strict tool path for a fixed personal run ($mode/$status)', async ({ mode, status }) => {
  const { userId, visitor } = await configurePersonal(mode)
  const matterId = uuidv7()
  const runId = uuidv7()
  await runInDurableObject(visitor, (_, ctx) => {
    const now = Date.now()
    ctx.storage.sql.exec(`INSERT INTO matter(matter_id,user_id,title,scenario,entry,expires_at,created_at,updated_at)
      VALUES(?,?,?,'research','explore',?,?,?)`, matterId, userId, topic, now + 60_000, now, now)
    ctx.storage.kv.put('model-access:personal:' + matterId, true)
  })
  const fixed: RunSpec = { ...spec, runId, kind: 'A2', chat: undefined, format: 'tool', modelMatterId: matterId,
    recoveryOwner: { userId, epoch: 0 } }
  const outbound = vi.fn(async (request: Request, init?: RequestInit) => {
    const name = MODEL_TOOL_DEFINITIONS.A2.name
    expect(await expectPersonalRequest(request, init)).toMatchObject({
      model: 'deepseek-flash', stream: true, thinking: { type: 'disabled' },
      tool_choice: { type: 'function', function: { name } },
      tools: [{ function: { name, strict: true } }],
    })
    return status === 200 ? completionFrames(fixed, { items: [] }) : Response.json({ error: { message: key } }, { status })
  })
  vi.stubGlobal('fetch', outbound)
  const run = (bindings.PI_RUNS as DurableObjectNamespace<PiRunDO>).getByName(runId)
  expect(await run.start(fixed)).toEqual({ accepted: true })
  await (await run.stream(0)).pipeTo(new WritableStream())
  expect(await run.result()).toMatchObject(status === 200
    ? { status: 'done', personal: true, reserved: false, usage, output: { items: [] } }
    : { status: 'failed', personal: true, reserved: false, code: 'UPSTREAM_ERROR', retryable: false })
  expect(outbound).toHaveBeenCalledTimes(mode === 'live' ? 1 : 0)
  await runInDurableObject(run, (_, ctx) => {
    expect(ctx.storage.kv.get('reserved')).toBeUndefined()
    expect(JSON.stringify([...ctx.storage.kv.list()]).includes(key)).toBe(false)
    const tables = ctx.storage.sql.exec(`SELECT name FROM sqlite_master
      WHERE type='table' AND name NOT GLOB '_cf_*' AND name NOT GLOB 'sqlite_*'`).toArray()
    expect(tables.length).toBeGreaterThan(0)
    for (const { name } of tables) {
      const table = '"' + String(name).replaceAll('"', '""') + '"'
      const rows = ctx.storage.sql.exec('SELECT * FROM ' + table).toArray()
      expect(JSON.stringify(rows).includes(key)).toBe(false)
    }
  })
})
