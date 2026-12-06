// T07 AT07：A2 先到、晚到、失败；同一材料支持一条主张、反驳另一条；核对中不得计为支持。
import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { beforeEach, expect, it, vi } from 'vitest'
import type { A2 } from '@prism/shared'
import type { Env } from '../../../src/env'
import type { MatterDO } from '../../../src/do/matter'
import type { RunSpec } from '../../../src/ai/attempt'
import { completionFrames, fakeCompletion, sampleOutput } from '../../../src/ai/fake'
import { projectClues } from '../../../src/modules/b1/core/projection'
import { uuidv7 } from '../../../src/lib/ids'
import { seedChecklist } from '../helpers/seed-route'

vi.mock('../../../src/ai/fake', { spy: true })
beforeEach(() => {
  vi.mocked(fakeCompletion).mockImplementation(spec => completionFrames(spec, sampleOutput(spec)))
})
const bindings = env as unknown as Env
const matters = bindings.MATTERS as DurableObjectNamespace<MatterDO>

const SCENARIOS = [
  ['career', '我想转产品，需要核实实际带教安排。'],
  ['research', '我想做问卷，需要核实实际样本渠道。'],
] as const
const MATERIALS = {
  career: '去年转岗的同事有每周一次带教，但今年的安排没有确认。',
  research: '上届研究生获得了两班样本，但今年的招募许可没有确认。',
}

const claims = {
  career: { routes: '去年转岗的同事有每周带教', lean: '考虑转产品', reason: '今年的带教安排已经确认' },
  research: { routes: '上届研究生获得了两个班的样本', lean: '考虑问卷研究', reason: '今年的样本招募许可已经确认' },
}

function delayedCompletion(spec: RunSpec, gate: Promise<void>) {
  return new Response(new ReadableStream({ async start(controller) {
    await gate
    controller.enqueue(new TextEncoder().encode(await completionFrames(spec, sampleOutput(spec)).text()))
    controller.close()
  } }), { headers: { 'content-type': 'text/event-stream' } })
}

async function begin(scenario: string, topic: string) {
  const session = await exports.default.fetch('https://prism.test/api/session', { method: 'POST', body: '{}' })
  const cookie = session.headers.get('set-cookie')!.split(';')[0]
  const start = await exports.default.fetch('https://prism.test/api/commands', { method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: uuidv7(), command: { type: 'start', topic, scenario, entry: 'explore' } }) })
  const { data } = await start.json() as { data: { created: string; taskId: string } }
  await expect.poll(async () => runInDurableObject(matters.getByName(data.created), (_, ctx) =>
    ctx.storage.sql.exec('SELECT runtime_purged_at FROM gen_run WHERE task_id=?', data.taskId).toArray()[0]?.runtime_purged_at),
  { timeout: 8000 }).toEqual(expect.any(Number))
  return { cookie, matterId: data.created }
}

function command(cookie: string, matterId: string, body: object, requestId = uuidv7()) {
  return exports.default.fetch(`https://prism.test/api/matters/${matterId}/commands`, { method: 'POST',
    headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ requestId, matterId, command: body }) })
}

/** 四项齐全且模型判断足够；粘贴一条材料；两条表层主张（方向、理由）已由 board 写入。 */
async function prepare(cookie: string, matterId: string, scenario: keyof typeof claims) {
  await runInDurableObject(matters.getByName(matterId), (_, ctx) => {
    const sql = ctx.storage.sql
    const message = String(sql.exec("SELECT message_id FROM message WHERE matter_id=? AND role='user' LIMIT 1", matterId).one().message_id)
    sql.exec('UPDATE matter_state SET understanding=60,is_understanding_enough=1 WHERE matter_id=?', matterId)
    for (const [slot, value] of Object.entries({ ...claims[scenario], limit: '无其他限制' })) seedChecklist(sql, matterId, slot, value, message, Date.now())
  })
  expect((await command(cookie, matterId, { type: 'material', text: MATERIALS[scenario] })).status).toBe(200)
}

const steps = (matterId: string) => runInDurableObject(matters.getByName(matterId), (_, ctx) =>
  ctx.storage.sql.exec(`SELECT chain_step,status,error_code FROM gen_task WHERE chain_id IS NOT NULL AND matter_id=?
    ORDER BY chain_step`, matterId).toArray())

const relations = (matterId: string) => runInDurableObject(matters.getByName(matterId), (_, ctx) =>
  ctx.storage.sql.exec(`SELECT r.relation,r.review_status,n.said,COALESCE(rt.label,n.text) AS text FROM evidence_relation r
      JOIN strata_node n ON n.node_id=r.claim_node_id LEFT JOIN matter_route rt ON rt.route_id=n.route_id
    WHERE r.matter_id=? ORDER BY n.created_at,n.node_id`, matterId).toArray())

const surfaceCards = (matterId: string) => runInDurableObject(matters.getByName(matterId), (_, ctx) =>
  projectClues(ctx.storage.sql, matterId).filter(node => node.said)
    .flatMap(node => node.materials as { id: string; relation?: string; quote: string }[]))

it.each(SCENARIOS)('AT07 %s A2 先到，同一材料支持一条主张、反驳另一条，且各自独立记录', async (scenario, topic) => {
  const { cookie, matterId } = await begin(scenario, topic)
  await prepare(cookie, matterId, scenario)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let runId: string | undefined
  let beforeA4: string[] = []
  const manifests = new Map<string, readonly string[]>()
  vi.mocked(fakeCompletion).mockImplementation((spec: RunSpec) => {
    if (spec.kind === 'A3' && spec.batch === 1) {
      manifests.set('A3', spec.manifest.materials)
      return delayedCompletion(spec, gate)
    }
    if (spec.kind !== 'A2') return completionFrames(spec, sampleOutput(spec))
    runId = spec.runId
    manifests.set('A2', spec.manifest.materials)
    const sent = (spec.state as { claims: { id: string; text: string }[] }).claims
    const first = sent.find(c => c.text === claims[scenario].routes)!.id
    const second = sent.find(c => c.text === claims[scenario].reason)!.id
    const material = spec.manifest.materials[0]
    const item = (claim_id: string, relation: A2['items'][number]['relation']) => ({ material_id: material, claim_id, relation,
      headline: '去年有带教安排', supports: '去年的安排', does_not_support: '今年仍然有效', missing_conditions: ['今年是否延续'], quote: MATERIALS[scenario].slice(0, 12), object_scope: '去年的团队' })
    return completionFrames(spec, { items: [item(first, 'supports'), item(second, 'contradicts')] } satisfies A2)
  })
  const board = await command(cookie, matterId, { type: 'board' })
  expect(board.status).toBe(200)
  const {traceId} = await board.json() as { traceId: string }
  try {
    await expect.poll(async () => (await steps(matterId)).find(row => row.chain_step === 'A2')?.status, { timeout: 12000 }).toBe('completed')
    expect((await steps(matterId)).find(row => row.chain_step === 'A3_1')?.status).not.toBe('completed')
    beforeA4 = await runInDurableObject(matters.getByName(matterId), (_, ctx) =>
      projectClues(ctx.storage.sql, matterId).filter(node => node.kind === '可能没想到').map(node => String(node.id)))
  } finally { release() }
  await expect.poll(async () => (await steps(matterId)).every(row => row.status === 'completed'), { timeout: 15000 }).toBe(true)
  expect(manifests.get('A3')).toEqual(manifests.get('A2'))
  const rows = await relations(matterId)
  expect(rows.map(row => row.relation).sort()).toEqual(['contradicts', 'supports'])
  expect(rows.every(row => row.review_status === 'valid')).toBe(true)
  expect(Object.fromEntries(rows.map(row => [row.text, row.relation]))).toEqual({
    [claims[scenario].routes]: 'supports', [claims[scenario].reason]: 'contradicts',
  })
  const cards = await surfaceCards(matterId)
  expect(cards.map(card => card.relation).sort()).toEqual(['反驳', '支持'])
  const byClaim = await runInDurableObject(matters.getByName(matterId), (_, ctx) =>
    [claims[scenario].routes,claims[scenario].reason].map(text =>
      (projectClues(ctx.storage.sql,matterId).find(node => node.text === text)?.materials as {relation?:string}[] | undefined)?.[0]?.relation))
  console.info('T13_OBS '+JSON.stringify({part:'parallel',scenario,runId,traceId,beforeA4,relations:byClaim}))
  expect(new Set(cards.map(card => card.id)).size).toBe(1)
  expect(cards.every(card => card.quote === MATERIALS[scenario].slice(0, 12))).toBe(true)
}, 30_000)

it.each(SCENARIOS)('AT07 %s A2 失败：关系保持无法判断，剖面照常完成', async (scenario, topic) => {
  const { cookie, matterId } = await begin(scenario, topic)
  await prepare(cookie, matterId, scenario)
  vi.mocked(fakeCompletion).mockImplementation((spec: RunSpec) => spec.kind === 'A2'
    ? new Response('upstream down', { status: 500 }) : completionFrames(spec, sampleOutput(spec)))
  expect((await command(cookie, matterId, { type: 'board' })).status).toBe(200)
  await expect.poll(async () => (await steps(matterId)).map(row => `${row.chain_step}:${row.status}`), { timeout: 20000 })
    .toEqual(['A2:failed', 'A3_1:completed', 'A3_2:completed', 'A4:completed'])
  // 04 §4.3：A2 失败时只显示来源状态，不存在任何“已支持”的有效关系。
  expect((await surfaceCards(matterId)).map(card => card.relation)).toEqual(['无法判断'])
  expect((await relations(matterId)).filter(row => row.review_status === 'valid' && row.relation === 'supports')).toEqual([])
}, 40_000)

it.each(SCENARIOS)('AT07 %s A2 晚到：A3 第二批等 A2 结束；核对中材料先显示来源，不计为支持', async (scenario, topic) => {
  const { cookie, matterId } = await begin(scenario, topic)
  await prepare(cookie, matterId, scenario)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const order: string[] = []
  vi.mocked(fakeCompletion).mockImplementation((spec: RunSpec) => {
    order.push(spec.kind + (spec.batch ? ':' + spec.batch : ''))
    if (spec.kind !== 'A2') return completionFrames(spec, sampleOutput(spec))
    return delayedCompletion(spec, gate)
  })
  expect((await command(cookie, matterId, { type: 'board' })).status).toBe(200)
  try {
    // A3 第一批先完成；A2 仍卡住。
    await expect.poll(async () => (await steps(matterId)).find(row => row.chain_step === 'A3_1')?.status, { timeout: 10000 }).toBe('completed')
    const mid = await steps(matterId)
    expect(mid.find(row => row.chain_step === 'A2')?.status).not.toBe('completed')
    expect(mid.find(row => row.chain_step === 'A3_2')?.status).toBe('pending')
    // 核对中：材料卡已在，但没有任何有效的支持关系。
    const card = await runInDurableObject(matters.getByName(matterId), (_, ctx) =>
      ctx.storage.sql.exec("SELECT card_status FROM evidence WHERE matter_id=?", matterId).toArray())
    expect(card).toEqual([{ card_status: 'user_reported' }])
    const pending = await relations(matterId)
    const visible = await surfaceCards(matterId)
    expect(pending).toEqual([expect.objectContaining({ review_status: 'needs_review', relation: 'undetermined' })])
    expect(visible).toHaveLength(1)
    expect(visible[0].relation).toBeUndefined()
  } finally { release() }
  await expect.poll(async () => (await steps(matterId)).every(row => row.status === 'completed'), { timeout: 15000 }).toBe(true)
  expect(order.indexOf('A3:2')).toBeGreaterThan(order.indexOf('A2'))
}, 40_000)

it.each(SCENARIOS)('AT07 %s 剖面完成后粘贴材料会单独核对，重放沿用同一张卡和任务', async (scenario, topic) => {
  const { cookie, matterId } = await begin(scenario, topic)
  await prepare(cookie, matterId, scenario)
  expect((await command(cookie, matterId, { type: 'board' })).status).toBe(200)
  await expect.poll(async () => (await steps(matterId)).map(row => row.status), { timeout: 15000 })
    .toEqual(['completed','completed','completed','completed'])

  const text = scenario === 'career' ? '部门已给我发来今年的带教排班。' : '学院已发出今年的问卷招募许可。'
  const calls: string[][] = []
  vi.mocked(fakeCompletion).mockImplementation(spec => {
    if (spec.kind !== 'A2') return completionFrames(spec, sampleOutput(spec))
    calls.push([...spec.manifest.materials])
    const claim = (spec.state as { claims: { id: string; text: string }[] }).claims.find(c => c.text === claims[scenario].reason)!
    return completionFrames(spec, { items: [{ material_id: spec.manifest.materials[0], claim_id: claim.id,
      relation: 'supports', headline: '材料要点', supports: '今年已有正式安排', does_not_support: '之后每年延续', missing_conditions: [],
      quote: text, object_scope: '今年' }] } satisfies A2)
  })
  const requestId = uuidv7()
  const send = () => command(cookie, matterId, { type: 'material', text }, requestId)
  const response = await send()
  expect(response.status).toBe(200)
  const { data } = await response.json() as { data: { taskId: string; evidenceId: string } }
  expect(data.taskId).toEqual(expect.any(String))
  expect((await (await send()).json())).toMatchObject({ data })
  await expect.poll(() => runInDurableObject(matters.getByName(matterId), (_, ctx) =>
    ctx.storage.sql.exec('SELECT status FROM gen_task WHERE task_id=?', data.taskId).one().status), { timeout: 10000 }).toBe('completed')
  expect(calls).toEqual([[data.evidenceId]])
  const cards = (await surfaceCards(matterId)).filter(card => card.id === data.evidenceId)
  expect(cards).toEqual([expect.objectContaining({ quote: text, relation: '支持' })])
}, 30_000)
