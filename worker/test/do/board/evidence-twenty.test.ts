// T-BOARD 验收：检索结果足够时剖面登记 20 条材料，分两批 A2 并行核对，A3 两批都看到全部材料。
import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { expect, it, vi } from 'vitest'
import type { Env } from '../../../src/env'
import type { MatterDO } from '../../../src/do/matter'
import { uuidv7 } from '../../../src/lib/ids'
import { seedChecklist } from '../helpers/seed-route'
import { guardedSearch } from '../../../src/sources/search-quota'
import { fakeCompletion, completionFrames, sampleOutput } from '../../../src/ai/fake'

vi.mock('../../../src/ai/fake', { spy: true })
vi.mock('../../../src/sources/search-quota', { spy: true })

const matters = (env as unknown as Env).MATTERS as DurableObjectNamespace<MatterDO>
const SCENARIOS = [
  ['career', '我在考虑从运营转产品。', ['转产品带教', '转产品薪资', '运营晋升', '产品岗门槛']],
  ['research', '我在比较毕业课题方向。', ['大模型课题算力', '传统方向发表', '导师指导', '课题延期']],
] as const

it.each(SCENARIOS)('%s 检索结果足够时登记 20 条材料，两批 A2 并行，A3 看到全部材料', async (scenario, topic, queries) => {
  const search = vi.mocked(guardedSearch).mockImplementation(async (_env, endpoint, query, allowed) => {
    if (!await allowed()) return { ok: false, reason: 'auth' }
    return { ok: true, items: [1, 2, 3, 4, 5].map(n => ({ contentId: endpoint + '-' + query + '-' + n, title: query + ' 经验 ' + n,
      summary: '有人在' + query + '时先试了两周再决定。', author: '答主', url: `https://www.zhihu.com/question/${query.length}/answer/${endpoint.length}${n}?q=${encodeURIComponent(query)}`,
      editedAt: null })) }
  })
  const manifests: Record<string, string[][]> = {}
  const running = new Set<string>()
  let overlapped = false
  vi.mocked(fakeCompletion).mockImplementation(spec => {
    if (spec.kind === 'A1') return completionFrames(spec, { ...sampleOutput(spec), search_queries: [...queries] })
    const key = spec.kind + (spec.batch ?? '')
    ;(manifests[key] ??= []).push([...spec.manifest.materials])
    const response = completionFrames(spec, sampleOutput(spec))
    if (spec.kind !== 'A2') return response
    return new Response(new ReadableStream({
      async start(controller) {
        running.add(spec.runId)
        if (running.size > 1) overlapped = true
        await new Promise(resolve => setTimeout(resolve, 300))
        running.delete(spec.runId)
        controller.enqueue(new Uint8Array(await response.arrayBuffer()))
        controller.close()
      },
    }), { headers: response.headers })
  })
  try {
    const session = await exports.default.fetch('https://prism.test/api/session', { method: 'POST', body: '{}' })
    const cookie = session.headers.get('set-cookie')!.split(';')[0]
    const start = await exports.default.fetch('https://prism.test/api/commands', { method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: uuidv7(), command: { type: 'start', topic, scenario, entry: 'explore' } }) })
    const { data } = await start.json() as { data: { created: string; taskId: string } }
    const matterId = data.created
    const db = <T>(fn: (sql: DurableObjectStorage['sql']) => T) =>
      runInDurableObject(matters.getByName(matterId), (_, ctx) => fn(ctx.storage.sql))
    await expect.poll(() => db(sql => sql.exec('SELECT status FROM gen_task WHERE task_id=?', data.taskId).one().status), { timeout: 8000 })
      .toBe('completed')
    await db(sql => {
      const message = String(sql.exec("SELECT message_id FROM message WHERE slot='topic'").one().message_id)
      sql.exec('UPDATE matter_state SET understanding=60,is_understanding_enough=1 WHERE matter_id=?', matterId)
      for (const slot of ['routes', 'limit', 'reason']) seedChecklist(sql, matterId, slot, '已确认的' + slot, message, Date.now())
    })
    const board = await exports.default.fetch(`https://prism.test/api/matters/${matterId}/commands`, { method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: uuidv7(), matterId, command: { type: 'board' } }) })
    expect(board.status).toBe(200)
    await expect.poll(() => db(sql => sql.exec(`SELECT chain_step,status FROM gen_task WHERE chain_id IS NOT NULL
      ORDER BY chain_step,task_id`).toArray().map(row => row.chain_step + ':' + row.status)), { timeout: 15000 })
      .toEqual(['A2:completed', 'A2:completed', 'A3_1:completed', 'A3_2:completed', 'A4:completed'])
    const batches = await db(sql => sql.exec(`SELECT COUNT(DISTINCT r.evidence_id) AS n FROM evidence_relation r
      JOIN gen_task t USING(task_id) WHERE t.chain_step='A2' GROUP BY t.task_id`).toArray().map(row => row.n))
    expect(batches).toEqual([10, 10])
    expect(await db(sql => sql.exec("SELECT COUNT(*) AS n FROM evidence WHERE card_status<>'link_only'").one().n)).toBe(20)
    expect(overlapped).toBe(true)
    expect(manifests.A2).toHaveLength(2)
    const all = manifests.A2.flat().sort()
    expect(new Set(all).size).toBe(20)
    expect([...manifests.A31[0]].sort()).toEqual(all)
    expect([...manifests.A32[0]].sort()).toEqual(all)
    expect(search).toHaveBeenCalled()
  } finally {
    vi.mocked(guardedSearch).mockRestore()
    vi.mocked(fakeCompletion).mockRestore()
  }
}, 30_000)
