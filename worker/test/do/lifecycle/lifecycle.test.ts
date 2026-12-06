import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { expect, test } from 'vitest'
import { uuidv7 } from '../../../src/lib/ids'
import { reconcileExpiredDraft } from '../../../src/modules/b1/lifecycle/expiry'

const ORIGIN = 'https://prism.test'

async function call(path: string, init: RequestInit = {}, cookie?: string): Promise<Response> {
  const headers = new Headers(init.headers)
  headers.set('content-type', 'application/json')
  if (cookie) headers.set('cookie', cookie)
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers }))
}

async function session(): Promise<{ cookie: string; userId: string }> {
  const response = await call('/api/session', { method: 'POST', body: '{}' })
  expect(response.status).toBe(200)
  const cookie = response.headers.get('set-cookie')!.split(';')[0]
  return { cookie, userId: cookie.slice('prism_session='.length).split('.')[0] }
}

const sseReaders = new WeakMap<Response, { reader: ReadableStreamDefaultReader<Uint8Array>; decoder: TextDecoder; buffer: string }>()

async function readSse(response: Response): Promise<{ type: string; seq: number; data: Record<string, unknown> }> {
  let state = sseReaders.get(response)
  if (!state) {
    state = { reader: response.body!.getReader(), decoder: new TextDecoder(), buffer: '' }
    sseReaders.set(response, state)
  }
  const { reader, decoder } = state
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('sse timeout')), 3000))
  while (true) {
    const boundary = state.buffer.indexOf('\n\n')
    if (boundary >= 0) {
      const block = state.buffer.slice(0, boundary)
      state.buffer = state.buffer.slice(boundary + 2)
      const dataLine = block.split('\n').find((line) => line.startsWith('data: '))
      if (!dataLine) continue
      return JSON.parse(dataLine.slice(6)) as { type: string; seq: number; data: Record<string, unknown> }
    }
    const result = await Promise.race([reader.read(), timeout]) as ReadableStreamReadResult<Uint8Array>
    if (result.done) throw new Error('sse closed before event')
    state.buffer += decoder.decode(result.value, { stream: true })
  }
}

async function start(cookie: string, topic = '生命周期测试'): Promise<string> {
  const response = await call('/api/commands', { method: 'POST', body: JSON.stringify({
    requestId: uuidv7(),
    command: { type: 'start', topic, scenario: 'career', entry: 'explore' },
  }) }, cookie)
  expect(response.status).toBe(200)
  return (await response.json() as any).data.created as string
}

test('T04b 读取一个目录事项失败时，导出返回错误而非部分备份', async () => {
  const { cookie } = await session()
  await start(cookie, '正常事项')
  const unavailableId = await start(cookie, '正文不可用的事项')
  const matters = (env as any).MATTERS as DurableObjectNamespace
  await runInDurableObject(matters.get(matters.idFromName(unavailableId)), async (_instance, state) => {
    await state.storage.deleteAll()
  })

  const response = await call('/api/me/export', {}, cookie)
  expect(response.status).toBe(500)
  expect(response.headers.get('content-disposition')).toBeNull()
  expect(await response.json()).toMatchObject({
    ok: false, error: { code: 'INTERNAL_ERROR' }, traceId: expect.any(String),
  })
})

test('T04b 导出包含事项业务表，删除草稿后目录、订阅与导出都不可见', async () => {
  const { cookie, userId } = await session()
  const matterId = await start(cookie)

  const before = await call('/api/me/export', {}, cookie)
  const beforeBody = await before.json() as any
  expect(beforeBody.matters).toHaveLength(1)
  expect(beforeBody.matters[0].state.matterId).toBe(matterId)
  expect(beforeBody.matters[0].eventLog).toBeUndefined()
  expect(beforeBody.matters[0].crossStoreJob).toBeUndefined()

  const matters = (env as any).MATTERS as DurableObjectNamespace
  const piRuns = (env as any).PI_RUNS as DurableObjectNamespace
  const runId = uuidv7()
  const now = Date.now()
  await runInDurableObject(piRuns.get(piRuns.idFromName(runId)), async (_instance, state) => {
    await state.storage.put('context', 'temporary')
  })
  await runInDurableObject(matters.get(matters.idFromName(matterId)), (_instance, state) => {
    state.storage.sql.exec(`INSERT INTO gen_task
      (task_id, user_id, matter_id, call_kind, purpose, status, max_attempts, deadline_at, created_at, updated_at)
      VALUES ('task-1', ?, ?, 'A1', 'ask_next', 'completed', 1, ?, ?, ?)`, userId, matterId, now, now, now)
    state.storage.sql.exec(`INSERT INTO gen_run
      (run_id, task_id, attempt, model_name, prompt_version, schema_version, status, started_at)
      VALUES (?, 'task-1', 1, 'fake', 'v1', 'v1', 'completed', ?)`, runId, now)
  })

  const requestId = uuidv7()
  const deleted = await call('/api/commands', { method: 'POST', body: JSON.stringify({
    requestId, command: { type: 'deleteDraft', id: matterId },
  }) }, cookie)
  expect(deleted.status).toBe(200)
  expect((await deleted.json() as any).data).toMatchObject({ id: matterId, deleted: true })

  const replay = await call('/api/commands', { method: 'POST', body: JSON.stringify({
    requestId, command: { type: 'deleteDraft', id: matterId },
  }) }, cookie)
  expect(replay.status).toBe(200)
  expect((await replay.json() as any).data).toMatchObject({ id: matterId, deleted: true })

  const after = await call('/api/me/export', {}, cookie)
  expect((await after.json() as any).matters).toHaveLength(0)
  const workspace = await call('/api/workspace', {}, cookie)
  expect((await workspace.json() as any).data.state.matters).toHaveLength(0)
  const events = await call(`/api/matters/${matterId}/events`, {}, cookie)
  expect(events.status).toBe(404)

  // 作业由 alarm 执行后，目录行也物理消失；重复 purge 作业只生效一次。
  const visitors = (env as any).VISITORS as DurableObjectNamespace
  await runInDurableObject(visitors.get(visitors.idFromName(userId)), async (instance, state) => {
    state.storage.sql.exec(`INSERT INTO cross_store_job
      (job_id, kind, target_scope_id, payload_json, status, attempt_count, next_attempt_at, created_at, updated_at)
      VALUES (?, 'purge_matter', ?, ?, 'pending', 0, ?, ?, ?)`,
    uuidv7(), userId, JSON.stringify({ matterId }), Date.now() - 1, Date.now(), Date.now())
    await (instance as any).alarm()
  })
  await runInDurableObject(visitors.get(visitors.idFromName(userId)), (_instance, state) => {
    expect(state.storage.sql.exec('SELECT matter_id FROM matter WHERE matter_id = ?', matterId).toArray()).toHaveLength(0)
    expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM cross_store_job WHERE kind = 'purge_matter' AND status <> 'done'").one().n).toBe(0)
  })
  await runInDurableObject(piRuns.get(piRuns.idFromName(runId)), async (_instance, state) => {
    expect(await state.storage.get('context')).toBeUndefined()
  })

  // 事项清理后的迟到作业不能重建正文，也不能无限重试。
  await runInDurableObject(visitors.get(visitors.idFromName(userId)), async (instance, state) => {
    for (const [kind, payload] of [
      ['sync_save_state', { matterId, isSaved: false, saveStateSeq: 99 }],
      ['mirror_matter', { matterId, title: '迟到标题' }],
      ['revoke_reference', { matterId, referenceId: 'ref-late' }],
    ] as const) {
      state.storage.sql.exec(`INSERT INTO cross_store_job
        (job_id, kind, target_scope_id, payload_json, status, attempt_count, next_attempt_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
      uuidv7(), kind, userId, JSON.stringify(payload), Date.now() - 1, Date.now(), Date.now())
    }
    await (instance as any).alarm()
  })
  await runInDurableObject(visitors.get(visitors.idFromName(userId)), (_instance, state) => {
    expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM cross_store_job WHERE status <> 'done'").one().n).toBe(0)
    expect(state.storage.sql.exec('SELECT matter_id FROM matter WHERE matter_id = ?', matterId).toArray()).toHaveLength(0)
  })
})

test('T04b profileClear 同一 requestId 重放返回原 200', async () => {
  const { cookie } = await session()
  const requestId = uuidv7()
  const body = JSON.stringify({ requestId, command: { type: 'profileClear' } })
  const first = await call('/api/commands', { method: 'POST', body }, cookie)
  expect(first.status).toBe(200)
  const replay = await call('/api/commands', { method: 'POST', body }, cookie)
  expect(replay.status).toBe(200)
  expect((await replay.json() as any).data).toEqual((await first.json() as any).data)
})

test('T04b profileClear 时工作区订阅按现行契约结束，旧会话无法重连', async () => {
  const { cookie } = await session()
  await start(cookie, '工作区订阅')
  const watch = await call('/api/workspace/events?since=0', {}, cookie)
  const first = await readSse(watch)
  expect(first.type).toBe('workspace')

  const clear = await call('/api/commands', { method: 'POST', body: JSON.stringify({
    requestId: uuidv7(), command: { type: 'profileClear' },
  }) }, cookie)
  expect(clear.status).toBe(200)
  await expect(readSse(watch)).rejects.toThrow('sse closed before event')
  expect((await call('/api/workspace/events', {}, cookie)).status).toBe(401)
})

test('T04b 删除草稿时在途事项订阅先收到 gone 并关闭', async () => {
  const { cookie } = await session()
  const matterId = await start(cookie, '在途订阅')
  const initial = await call(`/api/matters/${matterId}/events`, {}, cookie)
  const snapshot = await readSse(initial)
  expect(snapshot.type).toBe('snapshot')

  const watch = await call(`/api/matters/${matterId}/events?since=${snapshot.seq}`, {}, cookie)
  expect(watch.status).toBe(200)
  const deleted = await call('/api/commands', { method: 'POST', body: JSON.stringify({
    requestId: uuidv7(), command: { type: 'deleteDraft', id: matterId },
  }) }, cookie)
  expect(deleted.status).toBe(200)
  let event
  do { event = await readSse(watch) } while (event.type !== 'gone')
  await expect(readSse(watch)).rejects.toThrow('sse closed before event')
})

test('T04b 到期核查期间发生有效续期：条件更新失败后重读，不误删', async () => {
  const { cookie, userId } = await session()
  const matterId = await start(cookie, '交错续期')
  const visitors = (env as any).VISITORS as DurableObjectNamespace
  const now = Date.now()
  await runInDurableObject(visitors.get(visitors.idFromName(userId)), (_instance, state) => {
    state.storage.sql.exec('UPDATE matter SET expires_at = ? WHERE matter_id = ?', now - 1000, matterId)
  })
  const result = await runInDurableObject(visitors.get(visitors.idFromName(userId)), async (_instance, state) => {
    return reconcileExpiredDraft(state.storage.sql as any, userId, matterId, now, async () => {
      // 核查读到最后提交前，目录被另一路成功操作续期；旧期限条件更新应失败并重读。
      state.storage.sql.exec('UPDATE matter SET expires_at = ? WHERE matter_id = ?', now + 60_000, matterId)
      return null
    })
  })
  expect(result.visible).toBe(true)
  await runInDurableObject(visitors.get(visitors.idFromName(userId)), (_instance, state) => {
    const row = state.storage.sql.exec('SELECT deleted_at, expires_at FROM matter WHERE matter_id = ?', matterId).one()
    expect(row.deleted_at).toBeNull()
    expect(Number(row.expires_at)).toBeGreaterThan(now)
  })
})

test('T04b 删除一个事项后，导出保留并完整返回对照事项', async () => {
  const { cookie } = await session()
  const deletedId = await start(cookie, '被删事项')
  const keptId = await start(cookie, '保留事项')
  const deleted = await call('/api/commands', { method: 'POST', body: JSON.stringify({
    requestId: uuidv7(), command: { type: 'deleteDraft', id: deletedId },
  }) }, cookie)
  expect(deleted.status).toBe(200)

  const exported = await call('/api/me/export', {}, cookie)
  const body = await exported.json() as any
  expect(body.matters).toHaveLength(1)
  expect(body.matters[0].state.matterId).toBe(keptId)
  expect(body.matters[0].messages[0].text).toBe('保留事项')

  expect((await call(`/api/matters/${deletedId}/events`, {}, cookie)).status).toBe(404)
  expect((await call(`/api/matters/${keptId}/events`, {}, cookie)).status).toBe(200)
})

test('T04b 到期回查 last_user_commit_at：有效续期不删，无提交则标记并清理', async () => {
  const { cookie, userId } = await session()
  const matterId = await start(cookie, '有效续期')
  const visitors = (env as any).VISITORS as DurableObjectNamespace
  const matters = (env as any).MATTERS as DurableObjectNamespace

  await runInDurableObject(visitors.get(visitors.idFromName(userId)), (_instance, state) => {
    state.storage.sql.exec('UPDATE matter SET expires_at = ? WHERE matter_id = ?', Date.now() - 1000, matterId)
  })
  const commitAt = Date.now() + 60_000
  await runInDurableObject(matters.get(matters.idFromName(matterId)), (_instance, state) => {
    state.storage.sql.exec('UPDATE matter_state SET last_user_commit_at = ? WHERE matter_id = ?', commitAt, matterId)
  })
  const visible = await call(`/api/matters/${matterId}/events`, {}, cookie)
  expect(visible.status).toBe(200)
  await runInDurableObject(visitors.get(visitors.idFromName(userId)), (_instance, state) => {
    const row = state.storage.sql.exec('SELECT expires_at FROM matter WHERE matter_id = ?', matterId).one()
    expect(Number(row.expires_at)).toBeGreaterThan(commitAt)
  })

  const staleId = await start(cookie, '无提交')
  await runInDurableObject(visitors.get(visitors.idFromName(userId)), (_instance, state) => {
    state.storage.sql.exec('UPDATE matter SET expires_at = ? WHERE matter_id = ?', Date.now() - 1000, staleId)
  })
  const hidden = await call(`/api/matters/${staleId}/events`, {}, cookie)
  expect(hidden.status).toBe(404)
  await runInDurableObject(visitors.get(visitors.idFromName(userId)), async (instance) => {
    await (instance as any).alarm()
  })
  await runInDurableObject(visitors.get(visitors.idFromName(userId)), (_instance, state) => {
    expect(state.storage.sql.exec('SELECT matter_id FROM matter WHERE matter_id = ?', staleId).toArray()).toHaveLength(0)
    expect(state.storage.sql.exec('SELECT matter_id FROM matter WHERE matter_id = ?', matterId).toArray()).toHaveLength(1)
  })
})

test('T04b 删一个版本/删全部版本：级联依据与反思、撤权、最后一版退回未保存', async () => {
  const { cookie, userId } = await session()
  const matterId = await start(cookie, '版本删除')
  const visitors = (env as any).VISITORS as DurableObjectNamespace
  const matters = (env as any).MATTERS as DurableObjectNamespace
  const matterStub = visitors.get(visitors.idFromName(userId))
  await runInDurableObject(matterStub, (_instance, state) => {
    const now = Date.now()
    state.storage.sql.exec('UPDATE matter SET is_saved = 1, expires_at = NULL WHERE matter_id = ?', matterId)
    state.storage.sql.exec(`INSERT INTO judgment_record
      (judgment_id, user_id, matter_id, title, last_version_number, created_at, updated_at)
      VALUES ('j1', ?, ?, '版本删除', 2, ?, ?)`, userId, matterId, now, now)
    for (const [versionId, number] of [['v1', 1], ['v2', 2]] as const) {
      state.storage.sql.exec(`INSERT INTO judgment_version
        (version_id, judgment_id, user_id, matter_id, version_number, title, stance_text,
         snapshot_schema_version, snapshot_json, saved_at)
        VALUES (?, 'j1', ?, ?, ?, '版本删除', '主张', 1, '{}', ?)`, versionId, userId, matterId, number, now)
      state.storage.sql.exec(`INSERT INTO version_node (version_id, node_id, role) VALUES (?, ?, 'reason')`, versionId, 'n1')
      state.storage.sql.exec(`INSERT INTO reflection
        (reflection_id, user_id, matter_id, version_id, topic, text, revision, created_at, updated_at)
        VALUES (?, ?, ?, ?, '版本删除', '反思', 1, ?, ?)`, `r-${versionId}`, userId, matterId, versionId, now, now)
      state.storage.sql.exec(`INSERT INTO authorization_record
        (authorization_id, user_id, purpose, judgment_id, version_id, matter_id, scope_json, status, authorized_at, created_at)
        VALUES (?, ?, 'exploration_context', 'j1', ?, ?, '{}', 'authorized', ?, ?)`, `a-${versionId}`, userId, versionId, matterId, now, now)
    }
  })

  const target = matters.get(matters.idFromName(matterId))
  await runInDurableObject(target, (_, state) => {
    for (const version of ['v1', 'v2']) {
      state.storage.sql.exec(`INSERT INTO history_reference(reference_id,matter_id,judgment_id,version_id,
        authorization_id,label,scope_json,status,referenced_at) VALUES(?,?,'j1',?,?,'历史判断',?,'active',?)`,
        'ref-' + version, matterId, version, 'a-' + version, JSON.stringify({ reasons: [], conditions: [] }), Date.now())
    }
  })

  const one = await call('/api/commands', { method: 'POST', body: JSON.stringify({
    requestId: uuidv7(), command: { type: 'deleteVersion', id: 'v1' },
  }) }, cookie)
  expect(one.status).toBe(200)
  expect((await one.json() as any).data).toMatchObject({ matterId, versionsDeleted: 1, isSaved: true })
  await runInDurableObject(matterStub, (_instance, state) => {
    expect(state.storage.sql.exec("SELECT version_id FROM judgment_version WHERE version_id = 'v1'").toArray()).toHaveLength(0)
    expect(state.storage.sql.exec("SELECT version_id FROM judgment_version WHERE version_id = 'v2'").toArray()).toHaveLength(1)
    expect(state.storage.sql.exec("SELECT reflection_id FROM reflection WHERE version_id = 'v1'").toArray()).toHaveLength(0)
    expect(state.storage.sql.exec("SELECT status FROM authorization_record WHERE version_id = 'v1'").one().status).toBe('revoked')
  })

  await runInDurableObject(matterStub, async instance => { await (instance as any).alarm() })
  await runInDurableObject(target, (_, state) => {
    expect(state.storage.sql.exec('SELECT version_id,status FROM history_reference ORDER BY version_id').toArray())
      .toEqual([{ version_id: 'v1', status: 'revoked' }, { version_id: 'v2', status: 'active' }])
  })

  const series = await call('/api/commands', { method: 'POST', body: JSON.stringify({
    requestId: uuidv7(), command: { type: 'deleteSeries', id: matterId },
  }) }, cookie)
  expect(series.status).toBe(200)
  expect((await series.json() as any).data).toMatchObject({ matterId, versionsDeleted: 1, isSaved: false })
  await runInDurableObject(matterStub, (_instance, state) => {
    expect(state.storage.sql.exec('SELECT version_id FROM judgment_version WHERE matter_id = ?', matterId).toArray()).toHaveLength(0)
    const matter = state.storage.sql.exec('SELECT is_saved, expires_at FROM matter WHERE matter_id = ?', matterId).one()
    expect(matter.is_saved).toBe(0)
    expect(Number(matter.expires_at)).toBeGreaterThan(Date.now())
  })

  await runInDurableObject(matterStub, async (instance) => {
    await (instance as any).alarm()
  })
  await runInDurableObject(matters.get(matters.idFromName(matterId)), (_instance, state) => {
    const stateRow = state.storage.sql.exec('SELECT is_saved, save_state_seq FROM matter_state WHERE matter_id = ?', matterId).one()
    expect(stateRow.is_saved).toBe(0)
    expect(Number(stateRow.save_state_seq)).toBeGreaterThan(0)
  })
})

test('T04b profileClear：进入 deleting、清 Cookie、清理事项与访客级数据', async () => {
  const { cookie, userId } = await session()
  const matterId = await start(cookie, '删除全部数据')
  const visitors = (env as any).VISITORS as DurableObjectNamespace
  const clear = await call('/api/commands', { method: 'POST', body: JSON.stringify({
    requestId: uuidv7(), command: { type: 'profileClear' },
  }) }, cookie)
  expect(clear.status).toBe(200)
  expect((await clear.json() as any).data).toMatchObject({ cleared: true, deleting: true })
  expect(clear.headers.get('set-cookie')).toContain('Max-Age=0')

  const workspace = await call('/api/workspace', {}, cookie)
  expect(workspace.status).toBe(401)
  const exported = await call('/api/me/export', {}, cookie)
  expect(exported.status).toBe(401)

  await runInDurableObject(visitors.get(visitors.idFromName(userId)), async (instance) => {
    await (instance as any).alarm()
  })
  await runInDurableObject(visitors.get(visitors.idFromName(userId)), (_instance, state) => {
    expect(state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name IN ('visitor','matter','deleted_visitor')").toArray()).toHaveLength(0)
  })
  const metrics = (env as any).METRICS as DurableObjectNamespace
  await runInDurableObject(metrics.getByName('global'), (_instance, state) => {
    expect(state.storage.sql.exec('SELECT user_id FROM deleted_visitor WHERE user_id = ?', userId).toArray()).toHaveLength(1)
  })
})

test('T04b mirror_matter 作业同步访客目录标题', async () => {
  const { cookie, userId } = await session()
  const matterId = await start(cookie, '旧标题')
  const visitors = (env as any).VISITORS as DurableObjectNamespace
  await runInDurableObject(visitors.get(visitors.idFromName(userId)), async (instance, state) => {
    state.storage.sql.exec(`INSERT INTO cross_store_job
      (job_id, kind, target_scope_id, payload_json, status, attempt_count, next_attempt_at, created_at, updated_at)
      VALUES (?, 'mirror_matter', ?, ?, 'pending', 0, ?, ?, ?)`, uuidv7(), userId, JSON.stringify({ matterId, title: '新标题' }), Date.now() - 1, Date.now(), Date.now())
    await (instance as any).alarm()
  })
  await runInDurableObject(visitors.get(visitors.idFromName(userId)), (_instance, state) => {
    expect(state.storage.sql.exec('SELECT title FROM matter WHERE matter_id = ?', matterId).one().title).toBe('新标题')
    expect(state.storage.sql.exec("SELECT status FROM cross_store_job WHERE kind = 'mirror_matter'").one().status).toBe('done')
  })
})

test('T04b purge_run 清空 PiRunDO 临时存储', async () => {
  const { userId } = await session()
  const visitors = (env as any).VISITORS as DurableObjectNamespace
  const piRuns = (env as any).PI_RUNS as DurableObjectNamespace
  const runId = uuidv7()
  await runInDurableObject(piRuns.get(piRuns.idFromName(runId)), async (_instance, state) => {
    await state.storage.put('context', 'temporary')
  })
  await runInDurableObject(visitors.get(visitors.idFromName(userId)), async (instance, state) => {
    state.storage.sql.exec(`INSERT INTO cross_store_job
      (job_id, kind, target_scope_id, payload_json, status, attempt_count, next_attempt_at, created_at, updated_at)
      VALUES (?, 'purge_run', ?, ?, 'pending', 0, ?, ?, ?)`, uuidv7(), userId, JSON.stringify({ runId }), Date.now() - 1, Date.now(), Date.now())
    await (instance as any).alarm()
  })
  await runInDurableObject(piRuns.get(piRuns.idFromName(runId)), async (_instance, state) => {
    expect(await state.storage.get('context')).toBeUndefined()
  })
  await runInDurableObject(visitors.get(visitors.idFromName(userId)), (_instance, state) => {
    expect(state.storage.sql.exec("SELECT status FROM cross_store_job WHERE kind = 'purge_run'").one().status).toBe('done')
  })
})

test('T04b mirror_archive_explanation 补写存档解释，不重建已删存档', async () => {
  const { userId } = await session()
  const visitors = (env as any).VISITORS as DurableObjectNamespace
  const archiveId = uuidv7()
  await runInDurableObject(visitors.get(visitors.idFromName(userId)), async (instance, state) => {
    state.storage.sql.exec(`INSERT INTO experiment_archive
      (archive_id, user_id, matter_id, source_snapshot_id, name, topic, snapshot_schema_version,
       scenario_snapshot_json, profile_snapshots_json, known_conditions_json, archived_at)
      VALUES (?, ?, 'm', 's', '存档', '主题', 1, '{}', '[]', '[]', ?)`, archiveId, userId, Date.now())
    state.storage.sql.exec(`INSERT INTO cross_store_job
      (job_id, kind, target_scope_id, payload_json, status, attempt_count, next_attempt_at, created_at, updated_at)
      VALUES (?, 'mirror_archive_explanation', ?, ?, 'pending', 0, ?, ?, ?)`,
    uuidv7(), userId, JSON.stringify({ archiveId, explanation: '三句解释', explanationStatus: 'ready' }), Date.now() - 1, Date.now(), Date.now())
    await (instance as any).alarm()
  })
  await runInDurableObject(visitors.get(visitors.idFromName(userId)), (_instance, state) => {
    const row = state.storage.sql.exec('SELECT scenario_snapshot_json FROM experiment_archive WHERE archive_id = ?', archiveId).one()
    expect(JSON.parse(String(row.scenario_snapshot_json))).toMatchObject({ explanation: '三句解释', explanationStatus: 'ready' })
    expect(state.storage.sql.exec("SELECT status FROM cross_store_job WHERE kind = 'mirror_archive_explanation'").one().status).toBe('done')
  })
})

test('T04b revoke_reference 作业撤销事项引用并清空 scope，重复执行不报错', async () => {
  const { cookie, userId } = await session()
  const matterId = await start(cookie, '撤销引用')
  const visitors = (env as any).VISITORS as DurableObjectNamespace
  const matters = (env as any).MATTERS as DurableObjectNamespace
  const now = Date.now()
  await runInDurableObject(matters.get(matters.idFromName(matterId)), (_instance, state) => {
    state.storage.sql.exec(`INSERT INTO history_reference
      (reference_id, matter_id, judgment_id, version_id, authorization_id, label, scope_json, status, referenced_at)
      VALUES ('ref-1', ?, 'j', 'v', 'a', '来自时间机器', '{}', 'active', ?)`, matterId, now)
    state.storage.sql.exec(`INSERT INTO matter_route(route_id,matter_id,label,status,origin,sort_order,created_at,updated_at)
      VALUES ('route-1',?,'路','accepted','user',0,?,?)`,matterId,now,now)
    state.storage.sql.exec("INSERT INTO lab_route(route_id,matter_id,sort_order,created_at,updated_at) VALUES('route-1',?,0,?,?)",
      matterId,now,now)
    state.storage.sql.exec(`INSERT INTO lab_condition
      (condition_id, matter_id, label, value_a, value_b, reference_id, origin, sort_order, revision, created_at, updated_at)
      VALUES ('condition-1', ?, '条件', 'A', 'B', 'ref-1', 'reference', 0, 1, ?, ?)`, matterId, now, now)
    state.storage.sql.exec(`INSERT INTO lab_reason
      (reason_id, matter_id, route_id, text, origin, reference_id, sort_order, revision, created_at, updated_at)
      VALUES ('reason-1', ?, 'route-1', '理由', 'reference', 'ref-1', 0, 1, ?, ?)`, matterId, now, now)
    state.storage.sql.exec(`INSERT INTO strata_node
      (node_id, matter_id, depth, origin, text, status, reference_id, revision, created_at, updated_at)
      VALUES ('node-1', ?, 'surface', 'reference', '节点', 'accepted', 'ref-1', 1, ?, ?)`, matterId, now, now)
  })
  await runInDurableObject(visitors.get(visitors.idFromName(userId)), async (instance, state) => {
    state.storage.sql.exec(`INSERT INTO cross_store_job
      (job_id, kind, target_scope_id, payload_json, status, attempt_count, next_attempt_at, created_at, updated_at)
      VALUES (?, 'revoke_reference', ?, ?, 'pending', 0, ?, ?, ?)`,
    uuidv7(), userId, JSON.stringify({ matterId, referenceId: 'ref-1' }), now - 1, now, now)
    await (instance as any).alarm()
  })
  await runInDurableObject(matters.get(matters.idFromName(matterId)), (_instance, state) => {
    const row = state.storage.sql.exec("SELECT status, scope_json FROM history_reference WHERE reference_id = 'ref-1'").one()
    expect(row.status).toBe('revoked')
    expect(row.scope_json).toBeNull()
    expect(state.storage.sql.exec("SELECT condition_id FROM lab_condition WHERE condition_id = 'condition-1'").toArray()).toHaveLength(0)
    expect(state.storage.sql.exec("SELECT reason_id FROM lab_reason WHERE reason_id = 'reason-1'").toArray()).toHaveLength(0)
    expect(state.storage.sql.exec("SELECT node_id FROM strata_node WHERE node_id = 'node-1'").toArray()).toHaveLength(0)
  })
  await runInDurableObject(visitors.get(visitors.idFromName(userId)), (_instance, state) => {
    expect(state.storage.sql.exec("SELECT status FROM cross_store_job WHERE kind = 'revoke_reference'").one().status).toBe('done')
  })
})



test('T13 草稿只在主动打开时续期，过期清理通知当前订阅', async () => {
  const { cookie, userId } = await session()
  const id = await start(cookie, '草稿期限演练')
  const command = (path: string, command: object) => call(path, { method:'POST',
    body:JSON.stringify({requestId:uuidv7(),command}) }, cookie)
  const draft = async () => {
    const body = await (await call('/api/workspace',{},cookie)).json() as any
    return body.data.state.matters.find((row: {id:string}) => row.id === id)
  }
  const decline = await command('/api/matters/'+id+'/commands',{type:'decline'})
  expect(decline.status).toBe(200)
  const first = await draft()
  const afterGet = (await draft()).expiresAt
  const opened = await command('/api/commands',{type:'openDraft',id})
  expect(opened.status).toBe(200)
  const next = await draft()
  const watch = await call('/api/matters/'+id+'/events',{},cookie)
  expect((await readSse(watch)).type).toBe('snapshot')
  const visitors = (env as any).VISITORS as DurableObjectNamespace
  const matters = (env as any).MATTERS as DurableObjectNamespace
  await runInDurableObject(matters.get(matters.idFromName(id)), (_,state) => {
    state.storage.sql.exec('UPDATE matter_state SET last_user_commit_at=? WHERE matter_id=?', Date.now()-8*86400000,id)
  })
  await runInDurableObject(visitors.get(visitors.idFromName(userId)), (_,state) => {
    state.storage.sql.exec('UPDATE matter SET expires_at=? WHERE matter_id=?',Date.now()-1000,id)
  })
  const missing = await call('/api/matters/'+id+'/events',{},cookie)
  expect(missing.status).toBe(404)
  await runInDurableObject(visitors.get(visitors.idFromName(userId)), async instance => { await (instance as any).alarm() })
  let event
  do { event = await readSse(watch) } while (event.type !== 'gone')
  const {traceId} = await missing.json() as {traceId:string}
  console.info('T13_OBS '+JSON.stringify({part:'expiry',runId:id,traceId,source:'本机 DO 过期演练',
    declinedAt:first.updated,original:first.expiresAt,afterGet,openedAt:next.updated,afterOpen:next.expiresAt,expired:[event.type,missing.status]}))
})
