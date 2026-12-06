import { env, exports } from 'cloudflare:workers'
import { abortAllDurableObjects, runInDurableObject } from 'cloudflare:test'
import { afterEach, expect, test, vi } from 'vitest'
import type { Env } from '../../../src/env'
import type { PiRunDO } from '../../../src/do/pi-run'
import { completionFrames, fakeCompletion, sampleOutput } from '../../../src/ai/fake'
import type { MatterDO } from '../../../src/do/matter'
import { matterEvents } from '../helpers/matter-events'
import type { MetricsDO } from '../../../src/do/metrics'
import type { VisitorDO } from '../../../src/do/visitor'
import { uuidv7 } from '../../../src/lib/ids'

vi.mock('../../../src/ai/fake', { spy: true })
afterEach(() => vi.restoreAllMocks())

const bindings = env as unknown as {
  METRICS: DurableObjectNamespace<MetricsDO>
  VISITORS: DurableObjectNamespace<VisitorDO>
}
const metrics = () => bindings.METRICS.getByName('global')
async function call(path: string, cookie?: string, body?: unknown) {
  return exports.default.fetch(new Request('https://prism.test/api/' + path, {
    method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
    headers: { 'content-type': 'application/json', cookie: cookie ?? '' },
  }))
}
async function fixture(scenario: 'career' | 'research') {
  const session = await call('session', undefined, {})
  const cookie = session.headers.get('set-cookie')!.split(';')[0]
  const { data: { userId } } = await session.json() as any
  const start = await call('commands', cookie, { requestId: uuidv7(), command: {
    type: 'start', topic: scenario === 'career' ? '职业方向选择' : '升学科研方案选择', scenario, entry: 'lab',
  } })
  expect(start.status).toBe(200)
  const { data: { created: matterId } } = await start.json() as any
  return { cookie, userId, matterId, visitor: bindings.VISITORS.getByName(userId) }
}
function boundary(userId: string) {
  return runInDurableObject(metrics(), (_, state) => state.storage.kv.get<any>('boundary:' + userId))
}

test.each(['career', 'research'] as const)('%s 公开删除请求先登记，重放复用同一代，跨库完成后才解锁', async scenario => {
  const { cookie, userId, matterId, visitor } = await fixture(scenario)
  const body = { requestId: uuidv7(), command: { type: 'deleteDraft', id: matterId } }
  const first = await call('commands', cookie, body)
  expect(first.status).toBe(200)
  expect(await boundary(userId)).toMatchObject({ generation: 1, operation: { pending: true } })
  const replay = await call('commands', cookie, body)
  expect(replay.status).toBe(200)
  expect((await replay.json() as any).data).toEqual((await first.json() as any).data)
  await runInDurableObject(visitor, instance => instance.alarm())
  expect(await boundary(userId)).toMatchObject({ generation: 1, operation: { pending: false }, lastCompletedAt: expect.any(Number) })
})

test('独立界限丢失时删除不能先落库', async () => {
  const { cookie, userId, matterId, visitor } = await fixture('career')
  await runInDurableObject(metrics(), (_, state) => { state.storage.kv.delete('boundary:' + userId) })
  const result = await call('commands', cookie, { requestId: uuidv7(), command: { type: 'deleteDraft', id: matterId } })
  expect(result.ok).toBe(false)
  await runInDurableObject(visitor, (_, state) => {
    expect(state.storage.sql.exec('SELECT deleted_at FROM matter WHERE matter_id=?', matterId).one().deleted_at).toBe(null)
  })
})

test('科研访客全删后旧签名不能重建身份', async () => {
  const { cookie, userId, visitor } = await fixture('research')
  expect((await call('commands', cookie, { requestId: uuidv7(), command: { type: 'profileClear' } })).status).toBe(200)
  await runInDurableObject(visitor, instance => instance.alarm())
  expect((await call('session', cookie, {})).status).toBe(401)
  expect(await boundary(userId)).toMatchObject({ generation: 1, operation: { allData: true, pending: false } })
})

test.each(['career', 'research'] as const)('%s 本地点位隔离、逐对象核对及保留版本读回', async scenario => {
  const { cookie, userId, matterId, visitor } = await fixture(scenario)
  const matter = (env as unknown as Env).MATTERS.getByName(matterId) as DurableObjectStub<MatterDO>
  const open = async () => (await call('workspace', cookie)).json() as Promise<any>
  const save = async (stance: string) => {
    const res = await call('matters/' + matterId + '/commands', cookie, { requestId: uuidv7(), command: { type: 'save', judgment: {
      stance, reasons: [{ id: uuidv7(), text: '确认投入时间' }], conditions: [], confidence: '中', next: '下周复核',
    } } })
    expect(res.status, await res.clone().text()).toBe(200)
    return (await res.json() as any).data.versionId as string
  }
  const deletedVersion = await save('待删方案')
  const keptVersion = await save('保留方案')

  const started = await call('commands', cookie, { requestId: uuidv7(), command: {
    type: 'start', topic: '比对后撤销旧授权', scenario, entry: 'lab',
  } })
  expect(started.status).toBe(200)
  const { data: { created: targetId } } = await started.json() as any
  const target = (env as unknown as Env).MATTERS.getByName(targetId) as DurableObjectStub<MatterDO>
  const command = (command: unknown, requestId = uuidv7()) => call('matters/' + targetId + '/commands', cookie, { requestId, command })
  const referenced = await command({ type: 'reference', version: keptVersion })
  expect(referenced.status, await referenced.clone().text()).toBe(200)
  const { data: { id: ref } } = await referenced.json() as any
  let oldCursor = 0
  for await (const event of matterEvents(cookie, targetId)) {
    if (event.type !== 'snapshot') continue
    oldCursor = event.seq
    expect(event.matter.references).toHaveLength(1)
    break
  }
  const unsafeRef = await runInDurableObject(target, (_, state) => state.storage.sql
    .exec('SELECT status,scope_json,revoked_at FROM history_reference WHERE reference_id=?', ref).one())
  const revoke = scenario === 'career' ? { type: 'revoke', id: ref } : { type: 'clue', op: 'remove', id: ref }
  const revokeId = uuidv7()
  expect((await command(revoke, revokeId)).status).toBe(200)
  const erase = { requestId: uuidv7(), command: { type: 'deleteVersion', id: deletedVersion } }
  expect((await call('commands', cookie, erase)).status).toBe(200)
  await runInDurableObject(visitor, instance => instance.alarm())
  expect((await boundary(userId)).operation.pending).toBe(false)
  // Wait for normal fake A1 completion and the cleanup of its temporary runs before capturing.
  for (const object of [matter, target]) {
    await expect.poll(() => runInDurableObject(object, (_, state) => state.storage.sql
      .exec("SELECT COUNT(*) AS n FROM gen_task WHERE status IN ('pending','running','uncertain')").one().n)).toBe(0)
    await runInDurableObject(object, instance => instance.alarm())
  }

  const currentCursor = await runInDurableObject(target, (_, state) => Number(state.storage.sql.exec('SELECT seq_high FROM matter_state').one().seq_high))
  const stream = await call('matters/' + targetId + '/events?since=' + currentCursor, cookie)
  expect(stream.status).toBe(200)
  const reader = stream.body!.getReader()
  // Consume the comment sent while authorized before checking post-isolation bytes.
  const ready = await reader.read()
  expect(new TextDecoder().decode(ready.value)).toBe(': ping\n\n')
  const lock = await metrics().isolateLocalVisitor(userId)
  expect(lock).toBeTruthy()
  const writeWhileIsolated = { requestId: uuidv7(), expectedRevision: 1, command: { type: 'editClaim', changeType: 'wording', text: '隔离写入必须延后' } }
  expect((await call('matters/' + targetId + '/commands', cookie, writeWhileIsolated)).status).toBe(500)
  for (const path of ['workspace', 'me/export', 'workspace/events', 'matters/' + targetId + '/events']) {
    expect((await call(path, cookie)).status).toBe(500)
  }
  expect((await call('session', cookie, {})).status).toBe(500)
  expect(await reader.read()).toMatchObject({ done: true })
  const rejected = await metrics().reserveVisitorRun({ runId: uuidv7(), inputBytes: 100, outputTokens: 100 }, { userId, epoch: 0 })
  expect(rejected.granted).toBe(false)
  await runInDurableObject(visitor, instance => instance.alarm())
  await runInDurableObject(target, instance => instance.alarm())
  expect(await metrics().releaseLocalRecovery(userId, lock!)).toBe(false)
  await expect.poll(() => metrics().captureLocalRecovery(userId, lock!)).toBe(true)
  const cleanRef = await runInDurableObject(target, (_, state) => state.storage.sql
    .exec('SELECT status,scope_json,revoked_at FROM history_reference WHERE reference_id=?', ref).one())

  // Simulated local chronological points. Only the target is reset to its pre-revocation state.
  const marker = await runInDurableObject(target, (_, state) => {
    const point = state.storage.kv.get('local-recovery:point')
    state.storage.kv.delete('local-recovery:point')
    state.storage.sql.exec('UPDATE history_reference SET status=?,scope_json=?,revoked_at=? WHERE reference_id=?',
      unsafeRef.status, unsafeRef.scope_json, unsafeRef.revoked_at, ref)
    return point
  })
  expect(await metrics().releaseLocalRecovery(userId, lock!)).toBe(false)
  expect((await call('matters/' + targetId + '/events?since=' + oldCursor, cookie)).status).toBe(500)
  await runInDurableObject(target, (_, state) => {
    // Even the correct marker is insufficient when application rows diverge.
    state.storage.kv.put('local-recovery:point', marker)
  })
  expect(await metrics().releaseLocalRecovery(userId, lock!)).toBe(false)
  await runInDurableObject(target, (_, state) => {
    state.storage.sql.exec('UPDATE history_reference SET status=?,scope_json=?,revoked_at=? WHERE reference_id=?',
      cleanRef.status, cleanRef.scope_json, cleanRef.revoked_at, ref)
  })
  const kept = await runInDurableObject(visitor, (_, state) => {
    const before = state.storage.sql.exec('SELECT stance_text FROM judgment_version WHERE version_id=?', keptVersion).one().stance_text
    state.storage.sql.exec("UPDATE judgment_version SET stance_text='旧副本缺少后来保留内容' WHERE version_id=?", keptVersion)
    return before
  })
  expect(await metrics().releaseLocalRecovery(userId, lock!)).toBe(false)
  await runInDurableObject(visitor, (_, state) => {
    state.storage.sql.exec('UPDATE judgment_version SET stance_text=? WHERE version_id=?', kept, keptVersion)
  })
  await abortAllDurableObjects()
  expect(await metrics().releaseLocalRecovery(userId, lock!)).toBe(true)
  expect((await open()).data.state.versions).toMatchObject([{ id: keptVersion, stance: '保留方案' }])
  const exported = await call('me/export', cookie)
  expect(exported.status).toBe(200)
  expect((await exported.json() as any).versions.map((v: any) => v.versionId)).toEqual([keptVersion])
  for await (const event of matterEvents(cookie, targetId, oldCursor)) {
    if (event.type !== 'snapshot') continue
    expect(event.matter.references).toEqual([])
    expect(event.matter.topic).toBe('比对后撤销旧授权')
    break
  }
  expect((await command({ type: 'reference', version: deletedVersion })).status).toBe(404)
  expect((await command(revoke, revokeId)).status).toBe(200)
})

test('失败的清理继续占用代次，排队请求在重启后依序完成', async () => {
  const { cookie, userId, matterId, visitor } = await fixture('career')
  const spawned = await call('commands', cookie, { requestId: uuidv7(), command: {
    type: 'start', topic: '独立科研草稿', scenario: 'research', entry: 'lab',
  } })
  const nextId = (await spawned.json() as any).data.created
  const objects = (env as unknown as Env).MATTERS as DurableObjectNamespace<MatterDO>
  const badRunId = 'x'.repeat(129)
  await runInDurableObject(objects.getByName(matterId), (_, state) => {
    const now = Date.now()
    state.storage.sql.exec(`INSERT INTO gen_task(task_id,user_id,matter_id,call_kind,purpose,status,max_attempts,deadline_at,created_at,updated_at)
      VALUES('broken',?,?,'A1','ask_next','completed',1,?,?,?)`, userId, matterId, now, now, now)
    state.storage.sql.exec(`INSERT INTO gen_run(run_id,task_id,attempt,model_name,prompt_version,schema_version,status,started_at)
      VALUES(?,'broken',1,'fake','v1','1','completed',?)`, badRunId, now)
  })
  const first = { requestId: uuidv7(), command: { type: 'deleteDraft', id: matterId } }
  const second = { requestId: uuidv7(), command: { type: 'deleteDraft', id: nextId } }
  expect((await call('commands', cookie, first)).status).toBe(200)
  await runInDurableObject(visitor, instance => instance.alarm())
  const [replay, waiting] = await Promise.all([call('commands', cookie, first), call('commands', cookie, second)])
  expect(replay.status).toBe(200)
  expect(waiting.status).toBe(500)
  expect(await metrics().isolateLocalVisitor(userId)).toBeNull()
  const pending = await boundary(userId)
  expect(pending).toMatchObject({ generation: 1, operation: { pending: true } })
  await runInDurableObject(visitor, (_, state) => {
    expect(state.storage.sql.exec('SELECT deleted_at FROM matter WHERE matter_id=?', nextId).one().deleted_at).toBeNull()
    expect(state.storage.sql.exec("SELECT attempt_count FROM cross_store_job WHERE kind='purge_matter' AND status='pending'").one().attempt_count).toBeGreaterThan(0)
    expect([...state.storage.kv.list({ prefix: 'cleanup:job:' })]).toHaveLength(2)
  })

  await abortAllDurableObjects()
  await runInDurableObject(objects.getByName(matterId), (_, state) => state.storage.sql.exec('DELETE FROM gen_run WHERE run_id=?', badRunId).toArray())
  await runInDurableObject(bindings.VISITORS.getByName(userId), async (instance, state) => {
    state.storage.sql.exec("UPDATE cross_store_job SET next_attempt_at=0 WHERE kind='purge_matter' AND status='pending'")
    await instance.alarm()
  })
  expect(await boundary(userId)).toMatchObject({ generation: 2, operation: { pending: false } })
  expect((await call('commands', cookie, second)).status).toBe(200)
  expect((await call('commands', cookie, { ...second, command: { type: 'deleteDraft', id: matterId } })).status).toBe(409)
  expect((await call('matters/' + nextId + '/events', cookie)).status).toBe(404)
})

test('在途假上游的迟到正文不能流出或写回，隔离 alarm 不开新调用', async () => {
  let release: (() => void) | undefined
  vi.mocked(fakeCompletion).mockImplementation(spec => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      release = () => {
        void completionFrames(spec, sampleOutput(spec)).arrayBuffer().then(body => {
          controller.enqueue(new Uint8Array(body))
          controller.close()
        })
      }
    },
  }), { headers: { 'content-type': 'text/event-stream' } }))

  const { cookie, userId, matterId } = await fixture('research')
  await expect.poll(() => vi.mocked(fakeCompletion).mock.calls.length).toBe(1)
  const spec = vi.mocked(fakeCompletion).mock.calls[0][0]
  const appEnv = env as unknown as Env
  const matter = (appEnv.MATTERS as DurableObjectNamespace<MatterDO>).getByName(matterId)
  const run = (appEnv.PI_RUNS as DurableObjectNamespace<PiRunDO>).getByName(spec.runId)
  const seq = () => runInDurableObject(matter, (_, state) => state.storage.sql.exec('SELECT seq_high FROM matter_state').one().seq_high)
  const cursor = await seq()
  const stream = await call('matters/' + matterId + '/events?since=' + cursor, cookie)
  const reader = stream.body!.getReader()
  // Consume the comment sent while authorized before checking post-isolation bytes.
  const ready = await reader.read()
  expect(new TextDecoder().decode(ready.value)).toBe(': ping\n\n')
  const lock = await metrics().isolateLocalVisitor(userId)
  expect(lock).toBeTruthy()
  expect(await metrics().captureLocalRecovery(userId, lock!)).toBe(false)
  await runInDurableObject(run, () => release!())
  await runInDurableObject(matter, instance => instance.alarm())
  expect(await reader.read()).toMatchObject({ done: true })
  expect(await run.result()).toEqual({ status: 'empty' })
  expect(await seq()).toBe(cursor)
  expect(fakeCompletion).toHaveBeenCalledTimes(1)
  expect(await metrics().releaseLocalRecovery(userId, lock!)).toBe(false)
  await run.purge()
})

test('到期由公开读取触发登记，清除后导出中无该事项', async () => {
  const { cookie, userId, matterId, visitor } = await fixture('research')
  await runInDurableObject(visitor, (_, state) => {
    state.storage.sql.exec('UPDATE matter SET expires_at=? WHERE matter_id=?', Date.now() - 1, matterId)
  })
  expect((await call('matters/' + matterId + '/events', cookie)).status).toBe(404)
  expect(await boundary(userId)).toMatchObject({ generation: 1, operation: { pending: true } })
  await runInDurableObject(visitor, instance => instance.alarm())
  expect(await boundary(userId)).toMatchObject({ generation: 1, operation: { pending: false } })
  const download = await call('me/export', cookie)
  expect(download.status).toBe(200)
  expect((await download.json() as any).matters).toEqual([])
})
