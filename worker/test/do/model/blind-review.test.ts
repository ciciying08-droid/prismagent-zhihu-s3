import { env } from 'cloudflare:workers'
import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import type { MetricsDO } from '../../../src/do/metrics'
import type { Env } from '../../../src/env'
import type { MatterDO } from '../../../src/do/matter'
import { completionFrames, fakeCompletion } from '../../../src/ai/fake'
import { uuidv7 } from '../../../src/lib/ids'
import { ensureSchema } from '../../../src/store/schema'
import { projectClues, projectMatter } from '../../../src/modules/b1/core/projection'

vi.mock('../../../src/ai/fake', { spy: true })
afterEach(() => vi.restoreAllMocks())

it.each(['career', 'research'])('AT03 %s A4 只公布本链已通过的候选，遗漏项驳回', async scenario => {
  const matterId = uuidv7(), userId = uuidv7(), chainId = uuidv7(), reviewId = uuidv7(), producer = uuidv7()
  const keepId = uuidv7(), missingId = uuidv7(), otherId = uuidv7(), otherTask = uuidv7()
  const matter = ((env as unknown as Env).MATTERS as DurableObjectNamespace<MatterDO>).getByName(matterId)
  const variable = uuidv7(), condition = uuidv7()
  const bindings = env as unknown as Env
  const metrics = (bindings.METRICS as DurableObjectNamespace<MetricsDO>).getByName('global')
  await metrics.initVisitorBoundary(userId, Date.now())
  const visitor = bindings.VISITORS.getByName(userId)
  await runInDurableObject(visitor, (_, ctx) => {
    const sql = ctx.storage.sql, now = Date.now()
    ensureSchema(sql, now, work => ctx.storage.transactionSync(work))
    sql.exec('INSERT INTO visitor(user_id,created_at,updated_at,last_seen_at) VALUES(?,?,?,?)', userId, now, now, now)
    sql.exec("INSERT INTO matter(matter_id,user_id,title,scenario,entry,is_saved,created_at,updated_at) VALUES(?,?,?,?,'explore',1,?,?)",
      matterId, userId, '比较方向', scenario, now, now)
  })
  const calls: string[][] = []
  vi.mocked(fakeCompletion).mockImplementation(spec => {
    calls.push(spec.ids?.candidates ?? [])
    return completionFrames(spec, { reviews: [{ candidate_id: keepId, verdict: 'keep', basis: '已有材料',
      impact: '核实后再选择', uncertainty: '条件待核实', drop_reason: '' }] })
  })
  await runInDurableObject(matter, async (_, ctx) => {
    const sql = ctx.storage.sql, now = Date.now()
    ensureSchema(sql, now, work => ctx.storage.transactionSync(work))
    sql.exec('INSERT INTO matter_state(matter_id,user_id,topic,original_topic,scenario,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
      matterId, userId, '比较方向', '比较方向', scenario, now, now)
    for (const [id, chain] of [[producer, chainId], [otherTask, uuidv7()]]) {
      sql.exec(`INSERT INTO gen_task(task_id,matter_id,user_id,call_kind,purpose,chain_id,chain_step,status,max_attempts,deadline_at,created_at,updated_at)
        VALUES(?,?,?,'A3','board_nodes',?,'A3_2','completed',2,?,?,?)`, id, matterId, userId, chain, now, now, now)
    }
    for (const [ordinal, id] of [keepId, missingId, otherId].entries()) {
      sql.exec(`INSERT INTO strata_node(node_id,matter_id,origin_task_id,ordinal,kind,depth,origin,text,status,visibility,created_at,updated_at)
        VALUES(?,?,?,?,'blind','deep','ai',?,'candidate','pending_review',?,?)`, id, matterId, id === otherId ? otherTask : producer,
        ordinal, '候选' + ordinal, now, now)
    }
    sql.exec(`INSERT INTO lab_condition(condition_id,matter_id,label,value_a,value_b,origin,sort_order,created_at,updated_at)
      VALUES(?,?,'时间','充足','紧张','ai',0,?,?)`, condition, matterId, now, now)
    sql.exec(`INSERT INTO strata_node(node_id,matter_id,layer,kind,depth,origin,text,status,condition_id,created_at,updated_at)
      VALUES(?,?,'variable','cause','middle','ai','有时间参加吗','candidate',?,?,?)`, variable, matterId, condition, now, now)
    sql.exec("INSERT INTO node_basis VALUES(?,?,'basis')", variable, missingId)
    sql.exec(`INSERT INTO gen_task(task_id,matter_id,user_id,call_kind,purpose,chain_id,chain_step,status,max_attempts,deadline_at,created_at,updated_at)
      VALUES(?,?,?,'A4','blind_review',?,'A4','pending',2,?,?,?)`, reviewId, matterId, userId, chainId, now + 30_000, now, now)
    expect(projectClues(sql, matterId).map(n => n.id)).toEqual([variable])
    expect(projectMatter(sql, matterId, 0).conditions).toEqual([])
    await ctx.storage.setAlarm(now + 1000)
  })
  await runDurableObjectAlarm(matter)
  await expect.poll(async () => runInDurableObject(matter, (_, ctx) => projectClues(ctx.storage.sql, matterId).filter(n => n.kind === '可能没想到').map(n => n.id)),
    { timeout: 3000 }).toEqual([keepId])
  await expect.poll(() => runInDurableObject(metrics, (_, ctx) => ctx.storage.sql.exec(
    'SELECT issue_codes FROM turn_metric WHERE matter_id=? AND call_kind=?',
    matterId, 'A4').toArray())).toEqual([{ issue_codes: 'reviews:missing_review' }])
  expect(calls).toHaveLength(1)
  expect(calls[0].sort()).toEqual([keepId, missingId].sort())
  await runInDurableObject(matter, (_, ctx) => {
    const sql = ctx.storage.sql
    expect(sql.exec('SELECT visibility,drop_reason FROM strata_node WHERE node_id=?', missingId).one())
      .toEqual({ visibility: 'dropped', drop_reason: '审查未返回' })
    expect(sql.exec('SELECT visibility FROM strata_node WHERE node_id=?', otherId).one().visibility).toBe('pending_review')
    expect(sql.exec('SELECT status,condition_id FROM strata_node WHERE node_id=?', variable).one())
      .toEqual({ status: 'irrelevant', condition_id: null })
    const patches = sql.exec("SELECT payload_json FROM event_log WHERE event_type='patch' ORDER BY seq").toArray()
    expect(patches.map(row => JSON.parse(String(row.payload_json)).set)).toContainEqual(expect.objectContaining({
      clues: expect.arrayContaining([expect.objectContaining({ id: variable, status: '不相关' })]), conditions: [],
    }))
    const events = sql.exec("SELECT payload_json FROM event_log WHERE event_type='node'").toArray()
    expect(events.map(row => JSON.parse(String(row.payload_json)).node.id)).toEqual([keepId])
  })
})
