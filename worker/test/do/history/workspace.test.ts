import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { expect, it } from 'vitest'
import type { Workspace } from '@prism/shared/domain/types'
import type { Env } from '../../../src/env'
import { uuidv7 } from '../../../src/lib/ids'

const bindings = env as unknown as Env
async function open() {
  const url = 'https://prism.test/api'
  const response = await exports.default.fetch(url + '/session', { method: 'POST', body: '{}' })
  const cookie = response.headers.get('set-cookie')!.split(';')[0]
  const { data: { userId } } = await response.json() as { data: { userId: string } }
  return {
    owner: bindings.VISITORS.getByName(userId), userId,
    read: (path: string) => exports.default.fetch(url + path, { headers: { cookie } }),
    post: (path: string, body: unknown) => exports.default.fetch(url + path, { method: 'POST', headers: { cookie }, body: JSON.stringify(body) }),
  }
}

it.each([['career','职业方向选择'], ['research','升学科研方案选择']])('AT09 %s 工作区还原旧版判断和独立存档', async (scenario, topic) => {
  const { owner, userId, read, post } = await open()
  const start = await post('/commands', { requestId: uuidv7(), command: { type: 'start', topic, scenario } })
  const { data: { created: matter } } = await start.json() as { data: { created: string } }
  const now = Date.now(), judgment = uuidv7(), version = uuidv7(), archive = uuidv7()
  const reasons = [{ id: 'r1', text: '可以先试一个月' }]
  const pin = { id: 's1', conditions: [], values: {}, results: [], refs: [], explanation: '当时核对过的方案' }
  const profiles = [{ id: 'p1', text: '每周三个晚上有空' }], known = { limit: '通勤半小时' }
  await runInDurableObject(owner, (_, ctx) => {
    const sql = ctx.storage.sql
    sql.exec(`INSERT INTO judgment_record(judgment_id,user_id,matter_id,title,last_version_number,created_at,updated_at)
      VALUES (?,?,?,?,1,?,?)`, judgment,userId,matter,topic,now,now)
    sql.exec(`INSERT INTO judgment_version(version_id,judgment_id,user_id,matter_id,version_number,title,stance_text,confidence_level,
      next_step_text,next_step_confirmed_at,snapshot_schema_version,snapshot_json,saved_at) VALUES (?,?,?,?,1,?,'先试一个月','medium',?,?,1,?,?)`,
      version,judgment,userId,matter,topic,'约一次访谈',now,JSON.stringify({ reasons, pins: [pin], profiles, known }),now)
    sql.exec(`INSERT INTO experiment_archive(archive_id,user_id,matter_id,source_snapshot_id,name,topic,snapshot_schema_version,
      scenario_snapshot_json,profile_snapshots_json,known_conditions_json,archived_at) VALUES (?,?,?,'s1','三月',?,1,?,?,?,?)`,
      archive,userId,matter,topic,JSON.stringify(pin),JSON.stringify(profiles),JSON.stringify(known),now)
  })
  const { data: { state } } = await (await read('/workspace')).json() as { data: { state: Workspace } }
  expect(state.versions[0]).toMatchObject({ id: version, reasons, confidence: '中', next: '约一次访谈', pins: [pin], profiles, known, evidence: [], references: [] })
  expect(state.experiments[0]).toMatchObject({ ...pin, id: archive, name: '三月', profiles, known })
  const backup = await (await read('/me/export')).json() as { versions: { nextStepConfirmedAt: number; snapshotJson: string }[] }
  expect(backup.versions[0].nextStepConfirmedAt).toBe(now)
  expect(JSON.parse(backup.versions[0].snapshotJson)).toMatchObject({ reasons, pins: [pin] })
})


it('AT09 导出时已到期的草稿先核对期限，保留独立实验存档', async () => {
  const { owner, userId, read, post } = await open()
  const topic = '已到期的职业选择草稿'
  const started = await post('/commands', { requestId: uuidv7(), command: { type: 'start', topic, scenario: 'career' } })
  const { data: { created: matter } } = await started.json() as { data: { created: string } }
  await runInDurableObject(owner, (_, ctx) => {
    const now = Date.now()
    ctx.storage.sql.exec('UPDATE matter SET expires_at=? WHERE matter_id=?', now - 100, matter)
    ctx.storage.sql.exec(`INSERT INTO experiment_archive(archive_id,user_id,matter_id,source_snapshot_id,name,topic,
      snapshot_schema_version,scenario_snapshot_json,profile_snapshots_json,known_conditions_json,archived_at)
      VALUES(?,?,?,'s1','五月','留存实验',1,'{}','[]','{}',?)`, uuidv7(), userId, matter, now)
  })
  const download = await read('/me/export')
  expect(download.status).toBe(200)
  const body = await download.json() as { matters: unknown[]; experiments: unknown[] }
  expect(body.matters).toHaveLength(0)
  expect(body.experiments).toHaveLength(1)
})

it('AT09 删除全部清理访客库 A6 运行副本并使旧会话失效', async () => {
  const { owner, userId, post } = await open()
  const runId = uuidv7(), taskId = uuidv7(), pi = bindings.PI_RUNS.getByName(runId)
  await runInDurableObject(pi, (_, ctx) => ctx.storage.kv.put('result', { status: 'done', output: { items: [] }, reserved: false }))
  await runInDurableObject(owner, (_, ctx) => {
    const now = Date.now()
    ctx.storage.sql.exec(`INSERT INTO gen_task(task_id,user_id,call_kind,purpose,status,max_attempts,deadline_at,created_at,updated_at)
      VALUES (?,?,'A6','change_explain','uncertain',1,?,?,?)`,taskId,userId,now,now,now)
    ctx.storage.sql.exec(`INSERT INTO gen_run(run_id,task_id,attempt,model_name,prompt_version,schema_version,status,started_at)
      VALUES (?,?,1,'fake','A6.v1','1','uncertain',?)`,runId,taskId,now)
  })
  expect((await post('/commands',{ requestId: uuidv7(), command: { type: 'profileClear' } })).status).toBe(200)
  await runInDurableObject(owner, async (obj, ctx) => {
    await (obj as { alarm(): Promise<void> }).alarm()
    expect(ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE name='gen_task'").toArray()).toEqual([])
  })
  expect(await runInDurableObject(pi, (_, ctx) => ctx.storage.kv.get('result'))).toBeUndefined()
  expect((await post('/session',{})).status).toBe(401)
})
