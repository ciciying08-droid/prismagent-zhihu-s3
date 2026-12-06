import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { expect, test } from 'vitest'
import type { Env } from '../../../src/env'
import { uuidv7 } from '../../../src/lib/ids'
import { MIGRATIONS } from '../../../src/store/schema'
import { clientFrame } from '../helpers/matter-events'

test('T06 旧 SQLite 事项从旧游标打开，保留原回答并在下一轮获得 A1 分数', async () => {
  const session = await exports.default.fetch('https://prism.test/api/session', { method: 'POST', body: '{}' })
  const cookie = session.headers.get('set-cookie')!.split(';')[0]
  const user = cookie.slice('prism_session='.length).split('.')[0]
  const matter = uuidv7(), now = Date.now()
  const topic = '选择科研方向', answer = '问卷和公开数据', question = '选择它的理由是什么？'
  const visitor = (env as unknown as Env).VISITORS.getByName(user)
  await runInDurableObject(visitor, (_, ctx) => {
    ctx.storage.sql.exec(`INSERT INTO matter(matter_id,user_id,title,scenario,entry,expires_at,created_at,updated_at)
      VALUES(?,?,?,'research','explore',?,?,?)`, matter, user, topic, now + 86400000, now, now)
  })
  const stub = (env as unknown as Env).MATTERS.getByName(matter)
  await runInDurableObject(stub, (_, ctx) => {
    const sql = ctx.storage.sql
    for (const migration of MIGRATIONS.filter(m => m.version <= 3)) {
      sql.exec(migration.sql)
      sql.exec('INSERT OR IGNORE INTO schema_migration VALUES(?,?,?)', migration.version, migration.name, now)
    }
    sql.exec(`INSERT INTO matter_state(matter_id,user_id,topic,original_topic,scenario,seq_high,
      understanding_adjust,adjust_reason,created_at,updated_at) VALUES(?,?,?,?,'research',7,10,'旧微调',?,?)`,
      matter, user, topic, topic, now, now)
    sql.exec(`INSERT INTO message(message_id,matter_id,role,kind,slot,text,created_at,updated_at)
      VALUES('q1',?,'ai','question','routes','有哪些方案？',?,?),('q2',?,'ai','question','reason',?,?,?)`,
      matter, now, now, matter, question, now+2, now+2)
    sql.exec(`INSERT INTO message(message_id,matter_id,role,kind,slot,text,reply_to_message_id,created_at,updated_at)
      VALUES('a1',?,'user','answer','routes',?,'q1',?,?)`, matter, answer, now+1, now+1)
    sql.exec(`INSERT INTO checklist_item(matter_id,slot,value_text,status,origin,updated_at)
      VALUES(?,'routes',?,'confirmed','answer',?),(?,'topic',?,'confirmed','start',?)`, matter, answer, now, matter, topic, now)
    sql.exec(`INSERT INTO event_log VALUES(?,7,'patch','{"type":"patch","seq":7,"set":{"understandingAdjust":10}}',?)`, matter, now)
  })
  const fixture = { cookie, id: matter }
  const opened = await clientFrame(fixture, 7)
  expect(opened).toMatchObject({ type: 'snapshot', seq: 8, matter: {
    understanding: 0, understandingReason: '', understandingEnough: false, known: { topic }, routeLedger: [],
    dialogue: [{ question: '有哪些方案？', answer, slot: 'routes' }],
  } })
  const response = await exports.default.fetch('https://prism.test/api/matters/' + matter + '/commands', {
    method: 'POST', headers: { cookie }, body: JSON.stringify({
      requestId: uuidv7(), command: { type: 'answer', question, slot: 'reason', text: '我熟悉问卷设计', skip: false },
    }),
  })
  expect(response.status).toBe(200)
  const receipt = await response.json() as { data: { taskId: string } }
  await expect.poll(() => runInDurableObject(stub, (_, ctx) => ctx.storage.sql.exec(
    'SELECT status,error_code FROM gen_task WHERE task_id=?', receipt.data.taskId).one()), { timeout: 8000 })
    .toMatchObject({ status: 'completed', error_code: null })
  const after = await clientFrame(fixture, 7)
  expect(after).toMatchObject({ matter: { understanding: 16, known: { topic, reason: '我熟悉问卷设计' } } })
}, 16_000)
