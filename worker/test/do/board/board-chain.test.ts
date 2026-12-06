// T07 AT07：board 链从建链一路跑到终态（假上游）。验收先行：A2 未接入调度前，链会卡在 A2。
import { env, exports } from 'cloudflare:workers'
import { evictDurableObject, runInDurableObject } from 'cloudflare:test'
import { expect, it, vi } from 'vitest'
import type { A2, A3 } from '@prism/shared'
import type { Clue } from '@prism/shared/domain/types'
import type { Env } from '../../../src/env'
import type { MatterDO } from '../../../src/do/matter'
import { uuidv7 } from '../../../src/lib/ids'
import { seedChecklist } from '../helpers/seed-route'
import { fakeItems, type SearchEndpoint } from '../../../src/sources/zhihu'
import { guardedSearch } from '../../../src/sources/search-quota'
import { matterEvents } from '../helpers/matter-events'

import { A3_VERSION } from '../../../src/ai/prompts/a3'
import { A4_VERSION } from '../../../src/ai/prompts/a4'
import type { RunSpec } from '../../../src/ai/attempt'
import { fakeCompletion, completionFrames, sampleOutput } from '../../../src/ai/fake'

vi.mock('../../../src/ai/fake', { spy: true })
vi.mock('../../../src/sources/search-quota', { spy: true })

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
  const { data } = await start.json() as { data: { created: string; taskId: string } }
  return { cookie, matterId: data.created, firstQuestion: data.taskId }
}

const steps = (matterId: string) => runInDurableObject(matters.getByName(matterId), (_, ctx) =>
  ctx.storage.sql.exec(`SELECT chain_step,status,error_code FROM gen_task WHERE chain_id IS NOT NULL AND matter_id=?
    ORDER BY chain_step`, matterId).toArray())

it.each(SCENARIOS)('AT07 %s 链跑到终态：A2、A3_1 先行，A3_2、A4 随后，且先发表层节点', async (scenario, topic) => {
  const { cookie, matterId, firstQuestion } = await begin(scenario, topic)
  // 等首问结束，避免与链争用同一个调度。
  await expect.poll(async () => runInDurableObject(matters.getByName(matterId), (_, ctx) =>
    ctx.storage.sql.exec('SELECT runtime_purged_at FROM gen_run WHERE task_id=?', firstQuestion).toArray()[0]?.runtime_purged_at),
  { timeout: 8000 }).toEqual(expect.any(Number))
  await runInDurableObject(matters.getByName(matterId), (_, ctx) => {
    const sql = ctx.storage.sql
    const message = String(sql.exec("SELECT message_id FROM message WHERE matter_id=? AND role='user' LIMIT 1", matterId).one().message_id)
    sql.exec('UPDATE matter_state SET understanding=60,is_understanding_enough=1 WHERE matter_id=?', matterId)
    for (const slot of ['routes', 'limit', 'reason']) seedChecklist(sql, matterId, slot, '已确认的' + slot, message, Date.now())
  })
  const response = await exports.default.fetch(`https://prism.test/api/matters/${matterId}/commands`, { method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: uuidv7(), matterId, command: { type: 'board' } }) })
  expect(response.status).toBe(200)

  await expect.poll(async () => (await steps(matterId)).map(row => row.status), { timeout: 15000 })
    .toEqual(Array(4).fill('completed'))
  expect((await steps(matterId)).map(row => row.chain_step).sort()).toEqual(['A2', 'A3_1', 'A3_2', 'A4'])

  // 表层节点由程序先写，来自用户原话；AI 节点随后到达。
  const nodes = await runInDurableObject(matters.getByName(matterId), (_, ctx) =>
    ctx.storage.sql.exec('SELECT origin,depth,said,visibility FROM strata_node WHERE matter_id=? ORDER BY created_at,ordinal', matterId).toArray())
  expect(nodes[0]).toMatchObject({ origin: 'user', depth: 'surface', visibility: 'visible' })
  expect(nodes.some(node => node.origin === 'ai')).toBe(true)
  // 盲点候选经 A4 审查前后都不能以 pending_review 状态留下。
  expect(nodes.some(node => node.visibility === 'pending_review')).toBe(false)

  // SSE：重连后快照里 generation 四步都是 completed。
  const frames = matterEvents(cookie, matterId)
  const { value } = await frames.next()
  await frames.return(undefined)
  expect(value?.type).toBe('snapshot')
  expect((value as { matter: { generation: Record<string, string> } }).matter.generation)
    .toEqual({ A2: 'completed', A3_1: 'completed', A3_2: 'completed', A4: 'completed' })
}, 30_000)

it.each(SCENARIOS)('AT07 %s 检索后两批共享材料；手动重跑只续失败的步骤', async (scenario, topic) => {
  const manifests: Record<string, readonly string[]> = {}
  let fail = true
  vi.mocked(fakeCompletion).mockImplementation(spec => {
    if (spec.kind === 'A1') return completionFrames(spec, { ...sampleOutput(spec), search_queries: [topic.slice(0, 8)] })
    manifests[spec.kind + (spec.batch ?? '')] = spec.manifest.materials
    if (spec.kind === 'A2' && fail) return new Response('', { status: 503 })
    return completionFrames(spec, sampleOutput(spec))
  })
  try {
    const { cookie, matterId, firstQuestion } = await begin(scenario, topic)
    const db = <T>(fn: (sql: DurableObjectStorage['sql']) => T) =>
      runInDurableObject(matters.getByName(matterId), (_, ctx) => fn(ctx.storage.sql))
    await expect.poll(() => db(sql => sql.exec('SELECT status FROM gen_task WHERE task_id=?', firstQuestion).one().status)).toBe('completed')
    await db(sql => {
      const message = String(sql.exec("SELECT message_id FROM message WHERE role='user' LIMIT 1").one().message_id)
      sql.exec('UPDATE matter_state SET understanding=60,is_understanding_enough=1 WHERE matter_id=?', matterId)
      for (const slot of ['routes','limit','reason']) seedChecklist(sql, matterId, slot, '已确认的' + slot, message, Date.now())
    })
    const board = () => exports.default.fetch(`https://prism.test/api/matters/${matterId}/commands`, { method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: uuidv7(), matterId, command: { type: 'board' } }) })
    expect((await board()).status).toBe(200)
    await expect.poll(async () => (await steps(matterId)).map(row => row.status), {timeout:12000})
      .toEqual(['failed','completed','completed','completed'])
    expect(manifests.A2.length).toBeGreaterThan(0)
    expect(manifests.A31).toEqual(manifests.A2)
    expect(manifests.A32).toEqual(manifests.A2)
    fail = false
    expect((await board()).status).toBe(200)
    await expect.poll(async () => (await steps(matterId)).map(row => row.status), {timeout:12000})
      .toEqual(Array(4).fill('completed'))
    expect(await db(sql => sql.exec(`SELECT r.attempt FROM gen_run r JOIN gen_task t USING(task_id)
      WHERE t.chain_step='A2' ORDER BY r.attempt`).toArray().map(r => r.attempt))).toEqual([1,2,3])
  } finally { vi.mocked(fakeCompletion).mockRestore() }
}, 30000)

it.each(SCENARIOS)('AT07 %s 开剖面前已粘贴八份材料，同批核对且每张只登记一次', async (scenario, topic) => {
  const { cookie, matterId } = await begin(scenario, topic)
  const post = (command: object) => exports.default.fetch(`https://prism.test/api/matters/${matterId}/commands`, { method: 'POST',
    headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ requestId:uuidv7(),matterId,command }) })
  for (let i = 0; i < 8; i++) expect((await post({ type:'material', text:topic+i })).status).toBe(200)
  await runInDurableObject(matters.getByName(matterId), (_, ctx) => {
    const sql = ctx.storage.sql
    const message = String(sql.exec("SELECT message_id FROM message WHERE slot='topic'").one().message_id)
    sql.exec('UPDATE matter_state SET understanding=60,is_understanding_enough=1 WHERE matter_id=?', matterId)
    for (const slot of ['routes','limit','reason']) seedChecklist(sql,matterId,slot,'已确认的'+slot,message,Date.now())
  })
  expect((await post({type:'board'})).status).toBe(200)
  await expect.poll(async () => (await steps(matterId)).map(row => row.status), { timeout: 8000 })
    .toEqual(Array(4).fill('completed'))
  await expect.poll(() => runInDurableObject(matters.getByName(matterId), (_,ctx) => ctx.storage.sql.exec(
    `SELECT count(DISTINCT r.evidence_id) AS n FROM evidence_relation r JOIN gen_task t USING(task_id)
      WHERE t.call_kind='A2' AND t.status='completed' GROUP BY t.task_id ORDER BY n`).toArray().map(row=>row.n)), {timeout:8000}).toEqual([8])
}, 20000)


function mockSearch() {
  return vi.mocked(guardedSearch).mockImplementation(async (_env, endpoint, query, allowed) => {
    if (!await allowed()) return { ok: false, reason: 'auth' }
    return { ok: true, items: fakeItems(endpoint, query).map(item => ({
      ...item, url: item.url + '?query=' + encodeURIComponent(query),
    })) }
  })
}

async function confirmBoardSlots(matterId: string) {
  await runInDurableObject(matters.getByName(matterId), (_, ctx) => {
    const sql = ctx.storage.sql
    const message = String(sql.exec("SELECT message_id FROM message WHERE slot='topic'").one().message_id)
    sql.exec('UPDATE matter_state SET understanding=60,is_understanding_enough=1 WHERE matter_id=?', matterId)
    for (const slot of ['routes', 'limit', 'reason']) seedChecklist(sql, matterId, slot, '已确认的' + slot, message, Date.now())
  })
}

function postToMatter(cookie: string, matterId: string, command: object) {
  return exports.default.fetch(`https://prism.test/api/matters/${matterId}/commands`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: uuidv7(), matterId, command }),
  })
}

function registeredSearches(matterId: string) {
  return runInDurableObject(matters.getByName(matterId), (_, ctx) => ctx.storage.sql.exec(
    "SELECT platform,title FROM material_source WHERE is_sample=1 ORDER BY rowid").toArray())
}

it('预检索后驱逐 MatterDO，仍用原关键词登记材料', async () => {
  const queries = ['比较方案执行成本', '比较方案投入时间']
  vi.mocked(fakeCompletion).mockImplementation(spec => completionFrames(spec, spec.kind === 'A1'
    ? { ...sampleOutput(spec), search_queries: queries } : sampleOutput(spec)))
  const search = mockSearch()
  search.mockClear()
  try {
    const { cookie, matterId } = await begin('career', '我在比较两个方案。')
    await expect.poll(() => search.mock.results.length, { timeout: 8000 }).toBe(4)
    const responses = await Promise.all(search.mock.results.map(result => result.value))
    expect(responses.every(response => response.ok && response.items.length > 0)).toBe(true)
    await confirmBoardSlots(matterId)
    const stub = matters.getByName(matterId)
    await evictDurableObject(stub)
    expect((await postToMatter(cookie, matterId, { type: 'board' })).status).toBe(200)
    await expect.poll(async () => (await steps(matterId)).map(row => row.status), { timeout: 8000 })
      .toEqual(Array(4).fill('completed'))
    expect((await registeredSearches(matterId)).slice(0, 4)).toEqual([
      { platform: 'zhihu', title: queries[0] + ' 经验 1' },
      { platform: 'web', title: queries[1] + ' 经验 1' },
      { platform: 'web', title: queries[0] + ' 经验 1' },
      { platform: 'zhihu', title: queries[1] + ' 经验 1' },
    ])
    expect((await postToMatter(cookie, matterId, { type: 'board' })).status).toBe(200)
    expect(search.mock.calls.map(([, endpoint, query]) => [endpoint, query]))
      .toEqual([...queries, ...queries].flatMap(query => [['zhihu_search', query], ['global_search', query]]))
  } finally {
    search.mockRestore()
    vi.mocked(fakeCompletion).mockRestore()
  }
}, 20_000)

it('提前检索用完预算后仍按最近非空的去重关键词交错登记', async () => {
  const early = ['早期词一', '早期词二', '早期词三', '早期词四']
  const latest = ['最新词一', '最新词二', '最新词三']
  const search = mockSearch()
  search.mockClear()
  const outputs = [early, [...latest, ' 最新词一 '], []]
  vi.mocked(fakeCompletion).mockImplementation(spec => completionFrames(spec, spec.kind === 'A1'
    ? { ...sampleOutput(spec), search_queries: outputs.shift() ?? [] } : sampleOutput(spec)))
  try {
    const { cookie, matterId, firstQuestion } = await begin('career', '我在比较两个方案。')
    const stub = matters.getByName(matterId)
    const question = (taskId: string) => runInDurableObject(stub, (_, ctx) => ctx.storage.sql.exec(
      "SELECT text,slot FROM message WHERE task_id=? AND kind='question' AND is_done=1", taskId).toArray()[0])
    let taskId = firstQuestion
    for (const text of ['方案甲或方案乙', '我希望控制额外开支']) {
      await expect.poll(() => question(taskId), { timeout: 8000 }).toBeTruthy()
      await expect.poll(() => search.mock.calls.length, { timeout: 8000 }).toBe(8)
      const current = (await question(taskId))!
      const response = await postToMatter(cookie, matterId, { type: 'answer', ...(current.slot ? { slot: current.slot } : {}), question: current.text, text, skip: false })
      expect(response.status).toBe(200)
      taskId = (await response.json() as { data: { taskId: string } }).data.taskId
    }
    await expect.poll(() => question(taskId), { timeout: 8000 }).toBeTruthy()
    await confirmBoardSlots(matterId)
    expect((await postToMatter(cookie, matterId, { type: 'board' })).status).toBe(200)
    await expect.poll(() => registeredSearches(matterId), { timeout: 8000 }).toEqual(
      [0, 1].flatMap(rank => [0, 1].flatMap(pass => latest.map((query, i) => ({
        platform: (i + pass + rank) % 2 ? 'web' : 'zhihu', title: query + ' 经验 ' + (rank + 1),
      })))))
    const calls = search.mock.calls.map(([, endpoint, query]) => [endpoint, query])
    expect(calls).toEqual([...early, ...latest].flatMap(query => (['zhihu_search', 'global_search'] as SearchEndpoint[])
      .map(endpoint => [endpoint, query])))
    await expect.poll(async () => (await steps(matterId)).map(row => row.status), { timeout: 8000 })
      .toEqual(Array(5).fill('completed'))
  } finally {
    search.mockRestore()
    vi.mocked(fakeCompletion).mockRestore()
  }
}, 20_000)


it.each(['A3', 'A4'] as const)('%s 截断重试缩短输出，盲点最终可见', async kind => {
  const calls: RunSpec[] = []
  let testMatter: string
  const truncatedAttempts = kind === 'A4' ? 2 : 1
  vi.mocked(fakeCompletion).mockImplementation(spec => {
    const output = spec.kind === 'A4' ? { reviews: (spec.ids?.candidates ?? []).map(candidate_id => ({
      candidate_id, verdict: 'keep', basis: '有依据', impact: '影响比较', uncertainty: '', drop_reason: '',
    })) } : sampleOutput(spec)
    const response = completionFrames(spec, output)
    if (spec.modelMatterId !== testMatter || spec.kind !== kind || spec.batch === 2) return response
    calls.push(spec)
    if (calls.length > truncatedAttempts) return response
    return new Response(new ReadableStream({ async start(controller) {
      const frames = await response.text()
      controller.enqueue(new TextEncoder().encode(frames.replace('"finish_reason":"tool_calls"', '"finish_reason":"length"')))
      controller.close()
    } }), { headers: response.headers })
  })
  try {
    const { cookie, matterId, firstQuestion } = await begin('career', '我在比较两个方案。')
    testMatter = matterId
    const stub = matters.getByName(matterId)
    await expect.poll(() => runInDurableObject(stub, (_, ctx) => ctx.storage.sql.exec(
      'SELECT status FROM gen_task WHERE task_id=?', firstQuestion).one().status), { timeout: 8000 }).toBe('completed')
    await confirmBoardSlots(matterId)
    const board = () => postToMatter(cookie, matterId, { type: 'board' })
    expect((await board()).status).toBe(200)
    const generation = async () => (await steps(matterId)).map(row => row.status)
    if (kind === 'A4') {
      await expect.poll(generation, { timeout: 8000 }).toEqual(['completed', 'completed', 'completed', 'failed'])
      expect((await board()).status).toBe(200)
    }
    await expect.poll(generation, { timeout: 8000 }).toEqual(Array(4).fill('completed'))
    expect(calls).toHaveLength(truncatedAttempts + 1)
    expect(calls.every(spec => spec.promptVersion === (kind === 'A3' ? A3_VERSION : A4_VERSION))).toBe(true)
    expect(calls[0].task).not.toContain('上次被截断')
    for (const spec of calls.slice(1)) {
      expect(spec.task).toContain(kind === 'A3' ? '上次被截断：只提交有依据的节点' : '上次被截断：每个候选仍须提交一条结论')
    }
    const frames = matterEvents(cookie, matterId)
    const { value } = await frames.next()
    await frames.return(undefined)
    expect(value?.type === 'snapshot' && value.matter.clues.some((node: Clue) => node.kind === '可能没想到')).toBe(true)
  } finally { vi.mocked(fakeCompletion).mockRestore() }
}, 20_000)


it('A2 和 A3 部分丢弃时仍完成步骤，并记录白名单问题码', async () => {
  const calls: RunSpec[] = []
  vi.mocked(fakeCompletion).mockImplementation(spec => {
    const output = sampleOutput(spec)
    if (spec.kind === 'A1') return completionFrames(spec, { ...output, search_queries: ['方案投入', '方案限制'] })
    if (spec.kind === 'A2') {
      const { items } = output as A2
      items.push({ ...items[0], quote: '验收时故意提交的无效引文' })
      calls.push(spec)
    }
    if (spec.kind === 'A3' && spec.batch === 1) {
      const { nodes } = output as A3
      nodes.push({ ...nodes[0], quote: '验收时故意提交的无效引文' })
      calls.push(spec)
    }
    return completionFrames(spec, output)
  })
  try {
    const { cookie, matterId, firstQuestion } = await begin('career', '我在比较两个方案。')
    await expect.poll(() => runInDurableObject(matters.getByName(matterId), (_, ctx) => ctx.storage.sql.exec(
      'SELECT status FROM gen_task WHERE task_id=?', firstQuestion).one().status), { timeout: 8000 }).toBe('completed')
    await confirmBoardSlots(matterId)
    expect((await postToMatter(cookie, matterId, { type: 'board' })).status).toBe(200)
    await expect.poll(async () => (await steps(matterId)).map(row => row.status), { timeout: 8000 })
      .toEqual(Array(4).fill('completed'))
    expect(calls).toHaveLength(2)
    await expect.poll(() => runInDurableObject(bindings.METRICS.getByName('global'), (_, ctx) => ctx.storage.sql.exec(
      'SELECT call_kind,issue_codes,error_code FROM turn_metric WHERE run_id IN (?,?) ORDER BY call_kind',
      ...calls.map(spec => spec.runId)).toArray())).toEqual([
      { call_kind: 'A2', issue_codes: 'items.quote:not_verbatim', error_code: null },
      { call_kind: 'A3', issue_codes: 'nodes.quote:not_verbatim', error_code: null },
    ])
  } finally { vi.mocked(fakeCompletion).mockRestore() }
}, 20_000)
