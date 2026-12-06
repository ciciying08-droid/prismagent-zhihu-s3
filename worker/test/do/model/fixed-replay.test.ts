import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { expect, it, vi } from 'vitest'
import { MatterRuns } from '../../../src/ai/matter-runs'
import { fakeCompletion } from '../../../src/ai/fake'
import { scenarioGuides } from '@prism/shared/domain/scenarios'
import { uuidv7 } from '../../../src/lib/ids'
import type { Env } from '../../../src/env'
import type { MetricsDO } from '../../../src/do/metrics'
import { matterEvents } from '../helpers/matter-events'

vi.mock('../../../src/ai/fake', { spy: true })
const api = 'https://prism.test/api'
const bindings = env as unknown as Env
const metrics = (bindings.METRICS as DurableObjectNamespace<MetricsDO>).getByName('global')

async function snapshot(cookie: string, id: string) {
  for await (const frame of matterEvents(cookie, id)) {
    if (frame.type === 'snapshot') return frame.matter
    throw new Error('expected snapshot')
  }
  throw new Error('empty stream')
}

async function runStatus(id: string, task: string) {
  const stub = bindings.MATTERS.getByName(id)
  return runInDurableObject(stub, (_, ctx) => ctx.storage.sql.exec(
    'SELECT status,error_code FROM gen_run WHERE task_id=? AND runtime_purged_at IS NOT NULL', task).toArray())
}

it.each(['career','research'] as const)('同一访客同题的示例与自由输入、重开和切换 %s', async scenario => {
  const guide = scenarioGuides[scenario]
  const session = await exports.default.fetch(api + '/session', { method: 'POST', body: '{}' })
  const { data: { userId } } = await session.json() as { data: { userId: string } }
  const owner = bindings.VISITORS.getByName(userId)
  const cookie = session.headers.get('set-cookie')!.split(';')[0]
  const send = (path: string, command: object, requestId = uuidv7()) => exports.default.fetch(api + path, {
    method: 'POST', headers: { cookie }, body: JSON.stringify({ requestId, command }),
  })
  const start = { type: 'start', scenario, topic: guide.prompt }
  const fixed = { ...start, sampleId: scenario }
  async function create(command: object, requestId?: string) {
    const response = await send('/commands', command, requestId)
    expect(response.status).toBe(200)
    const {data,traceId} = await response.json() as {data:{created:string;taskId:string};traceId:string}
    return {...data,traceId}
  }
  const requestId = uuidv7()
  const before = await metrics.getAdminMetrics(1)
  vi.mocked(fakeCompletion).mockClear()
  await metrics.switchMode('replay')
  try {
    for (const invalid of [{ ...fixed, topic: guide.prompt + '改' }, { ...fixed, sampleId: 'other' },
      { ...fixed, scenario: scenario === 'career' ? 'research' : 'career' }, { ...start, modelMode: 'replay' }]) {
      expect((await send('/commands', invalid)).status).toBe(400)
    }
    const [sample, duplicate] = await Promise.all([create(fixed, requestId), create(fixed, requestId)])
    expect(duplicate).toMatchObject({created:sample.created,taskId:sample.taskId})
    expect((await send('/commands', start, requestId)).status).toBe(409)
    expect((await send('/commands', { ...fixed, selectedProfileIds: [uuidv7()] })).status).toBe(404)
    const free = await create(start)
    expect(sample.created).not.toBe(free.created)
    expect(await snapshot(cookie, sample.created)).toMatchObject({ modelMode: 'replay', clues: [] })
    expect(await snapshot(cookie, free.created)).toMatchObject({ modelMode: 'live', clues: [] })
    await expect.poll(() => runStatus(sample.created, sample.taskId), { timeout: 8000 }).toEqual([{ status: 'completed', error_code: null }])
    await expect.poll(() => runStatus(free.created, free.taskId), { timeout: 8000 }).toEqual([{ status: 'failed', error_code: 'RATE_LIMITED' }])
    expect((await snapshot(cookie, sample.created)).messages.at(-1)?.text).toBe(guide.questions[0].title)
    expect((await snapshot(cookie, free.created)).messages.at(-1)).toMatchObject({
      kind: 'note', done: true, retry: true, text: '这一轮没想好，请重试。',
    })
    const lab = await create({ ...fixed, entry: 'lab' })
    await expect.poll(() => runStatus(lab.created, lab.taskId), { timeout: 8000 }).toEqual([{ status: 'completed', error_code: null }])
    const options = await snapshot(cookie, lab.created)
    expect(options.routeLedger?.map(r => r.detail ?? r.label)).toEqual(guide.routes.map(r => r.text))
    expect(options.labCandidates?.map(c => c.text)).toEqual(guide.conditions.map(c => c.label))

    // Resume an intent committed before delivery to MatterDO. Retry after a mode switch
    // must initialize the very same object and publish only one directory event.
    const pending = uuidv7(), pendingId = uuidv7(), now = Date.now(), expiresAt = now + 7 * 86400000
    await runInDurableObject(owner, (_, ctx) => {
      const sql = ctx.storage.sql
      const digest = sql.exec('SELECT request_digest FROM idempotency_record WHERE request_id=?', requestId).one().request_digest
      sql.exec(`INSERT INTO matter(matter_id,user_id,title,scenario,entry,is_saved,expires_at,created_at,updated_at)
        VALUES(?,?,?,?,'explore',0,?,?,?)`, pendingId, userId, guide.prompt, scenario, expiresAt, now, now)
      sql.exec(`INSERT INTO idempotency_record(user_id,scope_id,request_id,command_type,request_digest,status,result_json,created_at,expires_at)
        VALUES(?,'visitor',?,'start',?,'processing',?,?,?)`, userId, pending, digest,
        JSON.stringify({ created: pendingId, expiresAt, modelMode: 'replay', profileRevisions: [] }), now, now + 86400000)
    })
    await metrics.switchMode('live')
    const recovered = await create(fixed, pending)
    expect(recovered.created).toBe(pendingId)
    expect((await snapshot(cookie, pendingId)).modelMode).toBe('replay')
    await expect.poll(() => runStatus(pendingId, recovered.taskId), { timeout: 8000 }).toMatchObject([{ status: 'completed' }])
    expect(await create(fixed, requestId)).toMatchObject({created:sample.created,taskId:sample.taskId})
    expect((await snapshot(cookie, sample.created)).modelMode).toBe('replay')
    expect((await snapshot(cookie, free.created)).modelMode).toBe('live')
    // Search preflight and the final send guard use the matter's stored mode after a global mode switch.
    const materialAccess = (id: string, sending: boolean) =>
      runInDurableObject(bindings.MATTERS.getByName(id), (_, ctx) =>
        new MatterRuns(ctx, bindings).materialAccess(id, sending))
    expect(await materialAccess(sample.created, false)).toBe(true)
    expect(await materialAccess(sample.created, true)).toBe(false)
    expect(await materialAccess(free.created, true)).toBe(true)
    const matched = await send('/matters/' + sample.created + '/commands', { type: 'answer',
      question: guide.questions[0].title, text: guide.questions[0].choices[0], skip: false })
    expect(matched.status).toBe(200)
    const next = await matched.json() as { data: { taskId: string } }
    await expect.poll(() => runStatus(sample.created, next.data.taskId), { timeout: 8000 }).toMatchObject([{ status: 'completed' }])
    expect((await snapshot(cookie, sample.created)).messages.at(-1)?.text).toBe(guide.questions[1].title)
    const answer = await send('/matters/' + sample.created + '/commands', { type: 'answer',
      question: guide.questions[1].title, text: '我自己写的新方向', skip: false })
    expect(answer.status).toBe(200)
    const { data } = await answer.json() as {data: {taskId: string}}
    await expect.poll(() => runStatus(sample.created, data.taskId), { timeout: 8000 }).toMatchObject([{ status: 'failed' }])
    expect((await snapshot(cookie, sample.created)).messages).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'user', text: '我自己写的新方向' })]))
    const profileId = uuidv7()
    await runInDurableObject(owner, (_, ctx) => {
      const sql = ctx.storage.sql
      sql.exec(`INSERT INTO profile(profile_id,user_id,category,slot,text,created_at,updated_at)
        VALUES(?,?,'constraints','limit','个人的时间约束',?,?)`, profileId, userId, now, now)
      sql.exec(`INSERT INTO profile_revision(profile_id,revision_number,category,slot,text,revised_at)
        SELECT profile_id,revision,category,slot,text,updated_at FROM profile WHERE profile_id=?`, profileId)
    })
    await runInDurableObject(metrics, (_, ctx) => ctx.storage.kv.put('daily_limit_micro_cny', 0))
    const exhausted = await create({ ...fixed, selectedProfileIds: [profileId] })
    await expect.poll(() => runStatus(exhausted.created, exhausted.taskId), { timeout: 8000 }).toMatchObject([{ status: 'failed' }])
    expect(await snapshot(cookie, exhausted.created)).toMatchObject({ modelMode: 'replay', known: { limit: '个人的时间约束' } })
    await runInDurableObject(metrics, (_, ctx) => ctx.storage.kv.delete('daily_limit_micro_cny'))
    expect(await metrics.getAdminMetrics(1)).toMatchObject({ daySpentCny: before.daySpentCny, dayReservedCny: before.dayReservedCny })
    expect(fakeCompletion).not.toHaveBeenCalled()
    console.info('T13_OBS '+JSON.stringify({part:'replay-dispatch',scenario,runId:sample.taskId,traceId:sample.traceId,
      replaySends:vi.mocked(fakeCompletion).mock.calls.length,source:'本机 DO 假上游派发计数'}))
    const live = await create(fixed)
    expect((await snapshot(cookie, live.created)).modelMode).toBe('live')
    await expect.poll(() => runStatus(live.created, live.taskId), { timeout: 8000 }).toMatchObject([{ status: 'completed' }])
    expect(fakeCompletion).toHaveBeenCalledTimes(1)
  } finally {
    await runInDurableObject(metrics, (_, ctx) => ctx.storage.kv.delete('daily_limit_micro_cny'))
    await metrics.switchMode('live')
  }
})
