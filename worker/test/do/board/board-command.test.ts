// T07 AT07 第一批：公开 board 命令的启动条件、建链与重发。验收先行：实现前这些用例应当失败。
import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { expect, it } from 'vitest'
import type { Env } from '../../../src/env'
import type { MatterDO } from '../../../src/do/matter'
import { uuidv7 } from '../../../src/lib/ids'
import { seedChecklist } from '../helpers/seed-route'
import { projectDialogue } from '../../../src/modules/b1/core/projection'

const bindings = env as unknown as Env
const matters = bindings.MATTERS as DurableObjectNamespace<MatterDO>

const SCENARIOS = [
  ['career', '我想转产品，需要核实实际带教安排。'],
  ['research', '我想做问卷，需要核实实际样本渠道。'],
] as const

async function begin(scenario: string, topic: string) {
  const session = await exports.default.fetch('https://prism.test/api/session', { method: 'POST', body: '{}' })
  const cookie = session.headers.get('set-cookie')!.split(';')[0]
  const start = await exports.default.fetch('https://prism.test/api/commands', { method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: uuidv7(), command: { type: 'start', topic, scenario, entry: 'explore' } }) })
  expect(start.status).toBe(200)
  const { data } = await start.json() as { data: { created: string; taskId: string } }
  await expect.poll(() => runInDurableObject(matters.getByName(data.created), (_, ctx) =>
    ctx.storage.sql.exec('SELECT status FROM gen_task WHERE task_id=?', data.taskId).one().status), { timeout: 8000 }).toBe('completed')
  return { cookie, matterId: data.created }
}

function board(cookie: string, matterId: string, requestId = uuidv7()) {
  return exports.default.fetch(`https://prism.test/api/matters/${matterId}/commands`, { method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ requestId, matterId, command: { type: 'board' } }) })
}

/** 准备满足生成入口的分数与路线。 */
async function reachThreshold(matterId: string) {
  await runInDurableObject(matters.getByName(matterId), (_, ctx) => {
    const sql = ctx.storage.sql
    const message = String(sql.exec("SELECT message_id FROM message WHERE matter_id=? AND role='user' LIMIT 1", matterId).one().message_id)
    sql.exec('UPDATE matter_state SET understanding=60,is_understanding_enough=1 WHERE matter_id=?', matterId)
    for (const slot of ['routes', 'limit', 'reason']) seedChecklist(sql, matterId, slot, '已确认的' + slot, message, Date.now())
  })
}

const chain = (matterId: string) => runInDurableObject(matters.getByName(matterId), (_, ctx) =>
  ctx.storage.sql.exec(`SELECT chain_id,chain_step,call_kind,purpose,status FROM gen_task
    WHERE chain_id IS NOT NULL AND matter_id=? ORDER BY created_at,task_id`, matterId).toArray())

it.each(['routes', 'candidate', 'withdrawn', 'understanding'])('AT07 %s 不满足门槛时拒绝生成剖面', async missing => {
  const { cookie, matterId } = await begin(...SCENARIOS[0])
  await reachThreshold(matterId)
  await runInDurableObject(matters.getByName(matterId), (_, ctx) => {
    const sql = ctx.storage.sql
    if (missing === 'understanding') sql.exec('UPDATE matter_state SET understanding=59')
    else if (missing === 'routes') sql.exec('DELETE FROM matter_route WHERE matter_id=?',matterId)
    else sql.exec('UPDATE matter_route SET status=?,withdrawn_at=? WHERE matter_id=?',
      missing, missing === 'withdrawn' ? Date.now() : null, matterId)
  })
  expect((await board(cookie, matterId)).status).toBe(422)
  expect(await chain(matterId)).toEqual([])
})

it.each(SCENARIOS)('AT07 %s 理解度不足时拒绝，不建任何剖面任务', async (scenario, topic) => {
  const { cookie, matterId } = await begin(scenario, topic)
  const response = await board(cookie, matterId)
  expect(response.status).toBe(422)
  const body = await response.json() as { ok: boolean; error: { code: string; details?: { reason?: string } } }
  expect(body.error.code).toBe('RULE_VIOLATION')
  expect(body.error.details?.reason).toBe('understanding_below_threshold')
  expect(await chain(matterId)).toEqual([])
})

it.each(SCENARIOS)('AT07 %s 了解程度和路线满足门槛后建一条含 A2、A3_1、A3_2、A4 的链', async (scenario, topic) => {
  const { cookie, matterId } = await begin(scenario, topic)
  await reachThreshold(matterId)
  const response = await board(cookie, matterId)
  expect(response.status).toBe(200)
  const rows = await chain(matterId)
  expect(rows.map(row => row.chain_step).sort()).toEqual(['A2', 'A3_1', 'A3_2', 'A4'])
  expect(new Set(rows.map(row => row.chain_id)).size).toBe(1)
  expect(Object.fromEntries(rows.map(row => [row.chain_step, row.purpose]))).toEqual({
    A2: 'material_check', A3_1: 'board_nodes', A3_2: 'board_nodes', A4: 'blind_review',
  })
})

it.each(SCENARIOS)('AT07 %s 问答已到上限时仍须满足生成门槛', async (scenario, topic) => {
  const { cookie, matterId } = await begin(scenario, topic)
  // 造出两个真实的问答对（只答了 topic 之外的两项，核心信息仍有缺项），再把上限压到已答轮数。
  await runInDurableObject(matters.getByName(matterId), (_, ctx) => {
    const sql = ctx.storage.sql
    const now = Date.now()
    for (let i = 0; i < 2; i++) {
      const question = uuidv7(now + i * 2)
      const answer = uuidv7(now + i * 2 + 1)
      sql.exec(`INSERT INTO message(message_id,matter_id,role,kind,text,slot,is_done,created_at,updated_at)
        VALUES(?,?,'ai','question','问题',NULL,1,?,?)`, question, matterId, now + i * 2, now + i * 2)
      sql.exec(`INSERT INTO message(message_id,matter_id,role,kind,text,reply_to_message_id,created_at,updated_at)
        VALUES(?,?,'user','answer','回答',?,?,?)`, answer, matterId, question, now + i * 2 + 1, now + i * 2 + 1)
    }
    expect(projectDialogue(sql, matterId).length).toBe(2)
    sql.exec('UPDATE matter_state SET turn_allowance=2 WHERE matter_id=?', matterId)
  })
  const response = await board(cookie, matterId)
  expect(response.status).toBe(422)
  expect(await chain(matterId)).toEqual([])
})

it.each(SCENARIOS)('AT07 %s 同一 requestId 重发只建一条链；链进行中的新请求返回同一条链', async (scenario, topic) => {
  const { cookie, matterId } = await begin(scenario, topic)
  await reachThreshold(matterId)
  const requestId = uuidv7()
  const first = await board(cookie, matterId, requestId)
  const again = await board(cookie, matterId, requestId)
  expect(first.status).toBe(200)
  expect(again.status).toBe(200)
  expect(await again.json()).toMatchObject({ ok: true, data: (await first.json() as { data: object }).data })
  const other = await board(cookie, matterId)
  expect(other.status).toBe(200)
  const rows = await chain(matterId)
  expect(rows).toHaveLength(4)
  expect(new Set(rows.map(row => row.chain_id)).size).toBe(1)
})

it.each(SCENARIOS)('AT07 %s 多选方向分列、标出倾向、保留原话和待补充项', async (scenario, topic) => {
  const { cookie, matterId } = await begin(scenario, topic)
  const routes = scenario === 'career' ? ['产品','研发'] : ['问卷','访谈']
  await runInDurableObject(matters.getByName(matterId), (_, ctx) => {
    const sql = ctx.storage.sql
    const message = String(sql.exec("SELECT message_id FROM message WHERE role='user' LIMIT 1").one().message_id)
    sql.exec('UPDATE matter_state SET understanding=60,is_understanding_enough=1 WHERE matter_id=?', matterId)
    for (const [slot,value] of [['routes',routes.join(' / ')],['lean',routes[1]],['reason','我有相关经验'],['limit','不确定']])
      seedChecklist(sql, matterId, slot, value, message, Date.now())
  })
  expect((await board(cookie, matterId)).status).toBe(200)
  const nodes = await runInDurableObject(matters.getByName(matterId), (_,ctx) => ctx.storage.sql.exec(
    `SELECT COALESCE((SELECT label FROM matter_route r WHERE r.route_id=n.route_id),text) AS text,
    COALESCE((SELECT is_lean FROM matter_route r WHERE r.route_id=n.route_id),is_lean) AS is_lean,
    missing_slot,layer,quote FROM strata_node n WHERE origin IN ('user','pending')`).toArray())
  expect(nodes).toEqual(expect.arrayContaining([
    expect.objectContaining({text:routes[0],is_lean:0,quote:topic}),
    expect.objectContaining({text:routes[1],is_lean:1,quote:topic}),
    expect.objectContaining({missing_slot:'experience',layer:'evidence'}),
  ]))
})
