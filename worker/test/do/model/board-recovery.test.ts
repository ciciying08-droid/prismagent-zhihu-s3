import { env, exports } from 'cloudflare:workers'
import { abortAllDurableObjects, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { MODEL_TOOL_DEFINITIONS, type A3 } from '@prism/shared'
import type { Env } from '../../../src/env'
import type { MatterDO } from '../../../src/do/matter'
import type { MetricsDO } from '../../../src/do/metrics'
import type { RunSpec } from '../../../src/ai/attempt'
import { completionFrames, fakeCompletion, sampleOutput } from '../../../src/ai/fake'
import { uuidv7 } from '../../../src/lib/ids'
import { ensureSchema } from '../../../src/store/schema'
import { matterEvents as events } from '../helpers/matter-events'

vi.mock('../../../src/ai/fake', { spy: true })
afterEach(() => vi.restoreAllMocks())
const bindings = env as unknown as Env

it.each([
  ['career', '我想转产品，需要核实实际带教安排。'],
  ['research', '我想做问卷，需要核实实际样本渠道。'],
])('AT03 %s 首批第 5 项后中断，alarm 读取已写节点并重新申请一次许可', async (scenario, topic) => {
  const session = await exports.default.fetch('https://prism.test/api/session', { method: 'POST', body: '{}' })
  const cookie = session.headers.get('set-cookie')!.split(';')[0]
  const start = await exports.default.fetch('https://prism.test/api/commands', { method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: uuidv7(), command: { type: 'start', topic, scenario, entry: 'explore' } }) })
  expect(start.status).toBe(200)
  const { traceId, data: { created: matterId, taskId: firstQuestion } } = await start.json() as { traceId:string; data: { created: string; taskId: string } }
  const taskId = uuidv7()
  const matters = bindings.MATTERS as DurableObjectNamespace<MatterDO>
  const metrics = bindings.METRICS as DurableObjectNamespace<MetricsDO>
  const readNodes = () => runInDurableObject(matters.getByName(matterId), (_, ctx) =>
    ctx.storage.sql.exec('SELECT node_id AS id, text, ordinal FROM strata_node WHERE origin_task_id=? ORDER BY ordinal', taskId).toArray())
  await expect.poll(async () => runInDurableObject(matters.getByName(matterId), (_, ctx) =>
    ctx.storage.sql.exec('SELECT runtime_purged_at FROM gen_run WHERE task_id=?', firstQuestion).toArray()[0]?.runtime_purged_at), { timeout: 6000 }).toEqual(expect.any(Number))
  const snapshots = events(cookie, matterId)
  const { value: initial } = await snapshots.next()
  await snapshots.return(undefined)
  expect(initial?.type).toBe('snapshot')
  const observations: RunSpec[] = []
  const labels = ['指导人和沟通频率','每周投入 1.5 小时','每周可以投入的时间','所需工具与基础训练','成果由谁评估','每周投入 15 小时','替代路线的进入条件']
  vi.mocked(fakeCompletion).mockImplementation(spec => {
    observations.push(structuredClone(spec))
    const template = (sampleOutput(spec) as A3).nodes[0]
    const node = (text: string) => ({ ...template, text })
    if (observations.length > 1) return completionFrames(spec, { nodes: [labels[1] + '。', ...labels.slice(5)].map(node) })
    const args = '{"nodes":[' + labels.slice(0, 5).map(text => JSON.stringify(node(text))).join(',') + ','
    const delta = { tool_calls: [{ index: 0, id: 'first', type: 'function', function: { name: MODEL_TOOL_DEFINITIONS.A3.name, arguments: args } }] }
    const frame = JSON.stringify({ id: 'fake', object: 'chat.completion.chunk', model: 'deepseek-flash', created: 1,
      choices: [{ index: 0, delta, finish_reason: null }] })
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode('data: ' + frame + '\n\n'))
    } }), { headers: { 'Content-Type': 'text/event-stream' } })
  })
  await runInDurableObject(matters.getByName(matterId), async (_, ctx) => {
    const sql = ctx.storage.sql
    const now = Date.now()
    const userId = sql.exec('SELECT user_id FROM matter_state WHERE matter_id=?', matterId).one().user_id
    sql.exec(`INSERT INTO gen_task(task_id,matter_id,user_id,call_kind,purpose,chain_id,chain_step,status,max_attempts,deadline_at,created_at,updated_at)
      VALUES(?,?,?,'A3','board_nodes',?,'A3_1','pending',2,?,?,?)`, taskId, matterId, userId, uuidv7(), now + 60_000, now, now)
    await ctx.storage.setAlarm(now + 30_000)
  })
  await runDurableObjectAlarm(matters.getByName(matterId))
  await expect.poll(async () => (await readNodes()).length, { timeout: 3000 }).toBe(5)
  const firstFive = await readNodes()
  const firstIds: string[] = []
  let cursor = initial!.seq
  for await (const event of events(cookie, matterId, cursor)) {
    cursor = event.seq
    if (event.type === 'node') firstIds.push(event.node.id)
    if (firstIds.length === 5) break
  }
  expect(firstIds).toEqual(firstFive.map(row => row.id))
  const wakeInBudget = await runInDurableObject(matters.getByName(matterId), async (_, ctx) => {
    const next = await ctx.storage.getAlarm()
    const deadline = ctx.storage.sql.exec('SELECT deadline_at FROM gen_task WHERE task_id=?', taskId).one().deadline_at
    return next !== null && next < Number(deadline)
  })
  expect(wakeInBudget).toBe(true)
  expect(observations).toHaveLength(1)
  await abortAllDurableObjects()
  await runDurableObjectAlarm(matters.getByName(matterId))
  await expect.poll(async () => runInDurableObject(matters.getByName(matterId), (_, ctx) =>
    ctx.storage.sql.exec('SELECT status,output_count FROM gen_task WHERE task_id=?', taskId).one()), { timeout: 4000 })
    .toEqual({ status: 'completed', output_count: 7 })
  const nodes = await readNodes()
  expect(nodes.slice(0, 5)).toEqual(firstFive)
  expect(nodes.map(row => row.ordinal)).toEqual([0, 1, 2, 3, 4, 5, 6])
  expect(nodes.map(row => row.text)).toEqual(labels)
  const resumedIds: string[] = [], resumedSeq:number[]=[]
  const disconnectedAt=cursor
  for await (const event of events(cookie, matterId, cursor)) {
    expect(event.seq).toBe(++cursor)
    resumedSeq.push(event.seq)
    if (event.type === 'node') resumedIds.push(event.node.id)
    if (event.type === 'patch' && event.set.generation?.A3_1 === 'completed') break
  }
  expect(resumedIds).toEqual(nodes.slice(5).map(row => row.id))
  for await (const event of events(cookie, matterId)) {
    expect(event).toMatchObject({ type: 'snapshot', seq: cursor,
      matter: { id: matterId, seq: cursor, generation: { A3_1: 'completed' }, generating: false } })
    if (event.type === 'snapshot') expect(event.matter.clues.map(n => n.id)).toEqual([...firstIds, ...resumedIds])
    break
  }
  expect(observations[1].state).toMatchObject({ existing_nodes: firstFive.map(({ id, text }) => ({ id, text })) })
  const attempts = await runInDurableObject(matters.getByName(matterId), (_, ctx) => {
    const events = ctx.storage.sql.exec("SELECT payload_json FROM event_log WHERE event_type='node' ORDER BY seq").toArray()
    expect(events.map(row => JSON.parse(String(row.payload_json)).node.id)).toEqual(nodes.map(row => row.id))
    return ctx.storage.sql.exec('SELECT run_id,status FROM gen_run WHERE task_id=? ORDER BY attempt', taskId).toArray()
  })
  expect(observations.map(item => item.runId)).toEqual(attempts.map(row => row.run_id))
  expect(new Set(observations.map(item => item.runId)).size).toBe(2)
  expect(attempts.map(row => row.status)).toEqual(['uncertain', 'completed'])
  await expect.poll(async () => runInDurableObject(metrics.getByName('global'), (_, ctx) =>
    attempts.map(({ run_id }) => Boolean(ctx.storage.kv.get('reserve:' + run_id) && ctx.storage.kv.get('sealed:' + run_id))))).toEqual([true, true])
  const headerSeq:number[]=[]
  for await(const frame of events(cookie,matterId,disconnectedAt,true)){
    headerSeq.push(frame.seq)
    if(frame.seq===cursor)break
  }
  const outside:string[]=[]
  for(const point of [undefined,cursor+1000]){
    for await(const frame of events(cookie,matterId,point)){ outside.push(frame.type);break }
  }
  const watch=events(cookie,matterId)
  await watch.next()
  const deleted=await exports.default.fetch('https://prism.test/api/commands',{method:'POST',headers:{cookie},
    body:JSON.stringify({requestId:uuidv7(),command:{type:'deleteDraft',id:matterId}})})
  expect(deleted.status).toBe(200)
  const gone=await watch.next()
  await watch.return(undefined)
  const after=await exports.default.fetch('https://prism.test/api/matters/'+matterId+'/events',{headers:{cookie}})
  console.info('T13_OBS '+JSON.stringify({part:'sse',source:'本机 DO 中断与重启',scenario,runId:taskId,traceId,
    cursor:disconnectedAt,resumedSeq,headerSeq,outside,deleted:[gone.value?.type,after.status],
    resumedNodes:[...firstIds,...resumedIds],continuousNodes:nodes.map(row=>row.id)}))
}, 18_000)

it('AT03 清理中的事项被驱逐后，旧 alarm 不再启动任务', async () => {
  const matterId = uuidv7(), userId = uuidv7(), taskId = uuidv7()
  await (bindings.METRICS as DurableObjectNamespace<MetricsDO>).getByName('global').initVisitorBoundary(userId, Date.now())
  const matters = bindings.MATTERS as DurableObjectNamespace<MatterDO>
  const matter = matters.getByName(matterId)
  await runInDurableObject(matter, async (_, ctx) => {
    const sql = ctx.storage.sql, now = Date.now()
    ensureSchema(sql, now, work => ctx.storage.transactionSync(work))
    sql.exec("INSERT INTO matter_state(matter_id,user_id,topic,original_topic,scenario,created_at,updated_at) VALUES(?,?,'方向','方向','career',?,?)",
      matterId, userId, now, now)
    sql.exec(`INSERT INTO gen_task(task_id,matter_id,user_id,call_kind,purpose,chain_id,chain_step,status,max_attempts,deadline_at,created_at,updated_at)
      VALUES(?,?,?,'A3','board_nodes',?,'A3_1','pending',2,?,?,?)`, taskId, matterId, userId, uuidv7(), now + 60_000, now, now)
    await ctx.storage.setAlarm(now + 30_000)
  })
  expect((await matter.fetch('https://matter/gone', { method: 'POST' })).ok).toBe(true)
  await abortAllDurableObjects()
  await runDurableObjectAlarm(matters.getByName(matterId))
  await runInDurableObject(matters.getByName(matterId), async (_, ctx) => {
    expect(ctx.storage.sql.exec('SELECT run_id FROM gen_run WHERE task_id=?', taskId).toArray()).toEqual([])
    expect(await ctx.storage.getAlarm()).toBeNull()
  })
})
