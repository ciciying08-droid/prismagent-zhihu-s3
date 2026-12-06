// 字段契约：服务端下发的每个事项字段，浏览器端解析器（web/src/api/remote.ts）都要接收。
// 事件全部经真实 SSE 接口交给真实客户端。客户端拒收时会丢弃游标重新订阅，测试据此指出被拒的事件。
import { runInDurableObject } from 'cloudflare:test'
import { scenarioGuides } from '@prism/shared/domain/scenarios'
import { exports } from 'cloudflare:workers'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { completionFrames, fakeCompletion, sampleOutput } from '../../../src/ai/fake'
import { uuidv7 } from '../../../src/lib/ids'
import { appendMatterEvent } from '../../../src/modules/b1/core/events'
import { projectMatter } from '../../../src/modules/b1/core/projection'
import { seedChecklist } from '../helpers/seed-route'
import { configureFixture } from '../helpers/seed-lab'
import { accepted, openMatter, scenes } from '../dialogue/context-fixture'

vi.mock('../../../src/ai/fake', { spy: true })

// 本地 fake 的评分可能停在默认值，这里固定给非零、非空、true。
const assessment = { understanding: 55, understanding_reason: '已说明比较方向与限制' }
beforeEach(() => {
  vi.mocked(fakeCompletion).mockImplementation(spec => {
    const output = sampleOutput(spec)
    return completionFrames(spec, spec.kind === 'A1' ? { ...output, ...assessment, ...(spec.chat ? { reflection: '目前可以确认两条路。' } : { enough: true }) } : output)
  })
})
afterEach(() => vi.restoreAllMocks())

type Matter = Awaited<ReturnType<typeof openMatter>>
type Frame = { type: string; seq: number; set?: Record<string, unknown>; matter?: Record<string, unknown> }

const highSeq = (m: Matter) => runInDurableObject(m.stub, (_, ctx) =>
  Number(ctx.storage.sql.exec('SELECT seq_high FROM matter_state WHERE matter_id=?', m.id).one().seq_high))

/** 从 since 订阅到当前最大序号；不带 since 时只取快照。任一事件被客户端拒收即失败。 */
async function delivered(m: Matter, since?: number): Promise<Frame[]> {
  const target = await highSeq(m)
  const { createRemoteClient } = await import('../../../../web/src/api/remote.ts' as string)
  const ctl = new AbortController()
  let subscriptions = 0
  const remote = createRemoteClient({ base: 'https://prism.test/api', whenVisible: async () => {}, sleep: async () => {},
    fetch: (url: string, init: RequestInit) => {
      if (url.includes('/events') && ++subscriptions > 1) {
        ctl.abort()
        return Promise.reject(new DOMException('rejected', 'AbortError'))
      }
      const headers = new Headers(init.headers)
      headers.set('cookie', m.cookie)
      return exports.default.fetch(url, { ...init, headers })
    } })
  const frames: Frame[] = []
  try {
    for await (const frame of remote.watch(m.id, since, ctl.signal)) {
      frames.push(frame as Frame)
      if (frame.seq >= target) break
    }
  } finally { ctl.abort() }
  const last = frames.at(-1)?.seq
  if (last !== target) {
    const rejected = await runInDurableObject(m.stub, (_, ctx) => ctx.storage.sql.exec(
      'SELECT payload_json FROM event_log WHERE scope_id=? AND seq>? ORDER BY seq LIMIT 1', m.id, last ?? since ?? 0).toArray()[0])
    throw Error('客户端未能接收事件：' + String(rejected?.payload_json ?? '快照'))
  }
  return frames
}

async function idle(m: Matter) {
  await expect.poll(() => runInDurableObject(m.stub, (_, ctx) => ctx.storage.sql.exec(
    `SELECT task_id FROM gen_task WHERE status IN ('pending','running','uncertain')
     UNION ALL SELECT task_id FROM gen_run WHERE runtime_purged_at IS NULL`).toArray().length), { timeout: 15_000 }).toBe(0)
}

async function run(m: Matter, command: object, revision?: number) {
  await accepted(await m.post(command, undefined, revision))
  await idle(m)
}

const patchKeys = (frames: Frame[]) => new Set(frames.flatMap(frame => Object.keys(frame.set ?? {})))

it.each(scenes)('$scenario 对话、剖面和岔路实际发出的事件全部被客户端接收', async scene => {
  const m = await openMatter(scene)
  await idle(m)
  const question = (await m.snapshot()).messages.filter(item => item.kind === 'question').at(-1)!
  await run(m, { type: 'answer', question: question.text, slot: question.slot, text: scene.route, skip: false })
  await run(m, { type: 'assist', mode: 'fact', place: 'board', text: scene.said })
  await run(m, { type: 'askSlot', slot: 'deadline' })
  await run(m, { type: 'editClaim', changeType: 'wording', text: scene.topic + '，优先考虑' + scene.label }, 1)
  await run(m, { type: 'carryToExplore' })

  await runInDurableObject(m.stub, (_, ctx) => {
    const sql = ctx.storage.sql
    const message = String(sql.exec("SELECT message_id FROM message WHERE matter_id=? AND role='user' LIMIT 1", m.id).one().message_id)
    sql.exec('UPDATE matter_state SET understanding=60,is_understanding_enough=1 WHERE matter_id=?', m.id)
    for (const slot of ['routes', 'limit', 'reason']) seedChecklist(sql, m.id, slot, '已确认的' + slot, message, Date.now())
  })
  await run(m, { type: 'board' })
  await run(m, { type: 'geoBegin', index: 0 })
  await run(m, { type: 'geoVisit', index: 1 })
  await run(m, { type: 'assist', mode: 'add', place: 'board', kind: '可选方向', text: scene.route })
  await accepted(await configureFixture(m,{routes:[{text:scene.route},{text:'另一条路线'}],
    conditions:[{label:scene.label,values:['已落实','待落实']}]}))
  await run(m, { type: 'labAdd', spec: { label: '每周可用天数', kind: 'number', hint: '', initial: 2, min: 0, max: 7 } })
  const condition = (await m.snapshot()).conditions[0]
  await run(m, { type: 'correct', condition: condition.id, value: 1 }, condition.revision)
  await run(m, { type: 'labSaveScenario', name: '当前情景' })

  const frames = await delivered(m, 0)
  expect(frames.map(frame => frame.seq)).toEqual(frames.map((_, i) => i + 1))
  expect([...patchKeys(frames)]).toEqual(expect.arrayContaining([
    'understanding', 'understandingReason', 'understandingEnough', 'known', 'topic', 'topicRevision', 'returnFromLab',
    'allowance', 'dialogue', 'loss', 'generating', 'generation', 'geoV2', 'routeLedger', 'labEntry', 'routes', 'conditions', 'facts',
    'labReady', 'values', 'metrics', 'labV2', 'corrections', 'audit', 'pins',
  ]))
  expect(frames.map(frame => frame.set)).toContainEqual(expect.objectContaining({
    understanding: expect.any(Number), understandingReason: assessment.understanding_reason, understandingEnough: false,
  }))
  expect(frames.some(frame => Number(frame.set?.understanding) > 0)).toBe(true)
  await delivered(m)
}, 60_000)

it.each(scenes)('$scenario 直达岔路的候选补丁被客户端接收', async scene => {
  const m = await openMatter(scene, undefined, 'lab')
  await idle(m)
  const frames = await delivered(m, 0)
  expect(patchKeys(frames)).toContain('labCandidates')
  expect(frames.find(frame => frame.set?.labCandidates)!.set).toMatchObject({ understandingEnough: false })
  await delivered(m)
}, 30_000)

// 04 §3.2 的全部线上字段。projectMatter 增减字段时这里要同步，并在下面补上非默认的测试数据。
const everyField = `id seq topicRevision topicBasis topic scenario updated draft modelMode known knownNotes understanding understandingReason
  understandingEnough profiles dialogue messages allowance loss cursor generating generation status missingMaterial
  clues routeLedger labEntry routes conditions facts labReady values metrics labV2 reasons references boardCarry pins corrections
  audit returnFromLab geoV2 pendingChanges labCandidates`.split(/\s+/)

it.each(scenes)('$scenario 每个字段取非默认值时，快照和补丁都被客户端接收', async scene => {
  const guide = scenarioGuides[scene.scenario]
  const m = await openMatter({ ...scene, topic: guide.prompt })
  await idle(m)
  const question = (await m.snapshot()).messages.filter(item => item.kind === 'question').at(-1)!
  await run(m, { type: 'answer', question: question.text, slot: question.slot, text: scene.route, skip: false })
  const since = await highSeq(m)

  const fields = await runInDurableObject(m.stub, (_, ctx) => {
    const sql = ctx.storage.sql, now = Date.now()
    const [node, route, condition, reason, source, evidence, reference, message, task] = Array.from({ length: 9 }, () => uuidv7())
    const userMessage = String(sql.exec("SELECT message_id FROM message WHERE matter_id=? AND role='user' LIMIT 1", m.id).one().message_id)
    sql.exec(`UPDATE matter_state SET understanding=65,understanding_reason=?,is_understanding_enough=1,is_saved=0,
      turn_allowance=40,loss_note='已撤回一项',status_text='正在整理',is_missing_material=1,lab_ready=1,is_return_from_lab=1
      WHERE matter_id=?`,assessment.understanding_reason,m.id)
    sql.exec(`INSERT INTO profile_snapshot(matter_id,profile_id,profile_revision_number,category,slot,text,selected_at)
      VALUES(?,?,1,'constraints','limit',?,?)`, m.id, uuidv7(), scene.said, now)
    sql.exec(`INSERT INTO history_reference(reference_id,matter_id,judgment_id,version_id,authorization_id,label,scope_json,status,referenced_at)
      VALUES(?,?,?,?,?,'历史判断',?,'active',?)`, reference, m.id, uuidv7(), uuidv7(), uuidv7(),
      JSON.stringify({ reasons: [{ id: 'r', text: scene.said }], conditions: [] }), now)
    sql.exec(`INSERT INTO lab_condition(condition_id,matter_id,label,value_a,value_b,verified_value,current_value,baseline_value,
      in_lab,is_carried,origin,sort_order,created_at,updated_at) VALUES(?,?,?,'是','否',1,1,0,1,1,'ai',0,?,?)`,
      condition, m.id, scene.label, now, now)
    sql.exec(`INSERT INTO strata_node(node_id,matter_id,layer,kind,depth,origin,text,quote,status,is_picked,condition_id,created_at,updated_at)
      VALUES(?,?,'claim','cause','middle','ai',?,?,'accepted',1,?,?,?)`, node, m.id, scene.label, scene.said, condition, now, now)
    sql.exec(`INSERT INTO material_source(source_id,matter_id,platform,url,title,published_at,fetch_status,created_at,updated_at)
      VALUES(?,?,'web','https://example.org/fact',?,17,'available',?,?)`, source, m.id, scene.label, now, now)
    sql.exec(`INSERT INTO evidence(evidence_id,matter_id,source_id,card_status,quote_text,created_at,updated_at)
      VALUES(?,?,?,'verified',?,?,?)`, evidence, m.id, source, scene.said, now, now)
    sql.exec('INSERT INTO node_material VALUES(?,?)', node, evidence)
    sql.exec(`INSERT INTO matter_route(route_id,matter_id,label,status,origin,sort_order,created_at,updated_at)
      VALUES(?,?,?,'accepted','user',0,?,?)`,route,m.id,scene.route,now,now)
    sql.exec(`INSERT INTO lab_route(route_id,matter_id,is_carried,sort_order,created_at,updated_at)
      VALUES(?,?,1,0,?,?)`,route,m.id,now,now)
    sql.exec(`INSERT INTO lab_reason(reason_id,matter_id,route_id,text,origin,sort_order,created_at,updated_at)
      VALUES(?,?,?,?,'user',0,?,?)`, reason, m.id, route, scene.said, now, now)
    sql.exec('INSERT INTO reason_condition VALUES(?,?,1)', reason, condition)
    for (const [origin, key, label] of [['metric', guide.metrics[0].id, guide.metrics[0].label], ['custom', null, '每周可用天数']]) {
      sql.exec(`INSERT INTO lab_variable(variable_id,matter_id,origin,metric_key,label,kind,spec_json,current_value_json,
        baseline_value_json,sort_order,created_at,updated_at) VALUES(?,?,?,?,?,'number','{"min":0,"max":9}','3','2',0,?,?)`,
        uuidv7(), m.id, origin, key, label, now, now)
    }
    sql.exec(`INSERT INTO scenario_snapshot(snapshot_id,matter_id,kind,name,snapshot_schema_version,snapshot_json,created_at,updated_at)
      VALUES(?,?,'saved','当时的选择',1,?,?,?)`, uuidv7(), m.id,
      JSON.stringify({ conditions: [], values: {}, results: [] }), now, now)
    sql.exec(`INSERT INTO fact_correction(correction_id,matter_id,condition_id,new_value,via,created_at,undone_at)
      VALUES(?,?,?,1,'direct',?,?)`, uuidv7(), m.id, condition, now, now)
    sql.exec(`INSERT INTO strata_progress(matter_id,is_started,active_layer,updated_at) VALUES(?,1,2,?)
      ON CONFLICT(matter_id) DO UPDATE SET is_started=1,active_layer=2`, m.id, now)
    sql.exec('INSERT OR IGNORE INTO strata_layer_visit(matter_id,layer_index,explored_at) VALUES(?,1,?)', m.id, now)
    sql.exec(`INSERT INTO pending_change(change_id,matter_id,from_reason_id,from_text,to_text,quote,source_message_id,status,created_at)
      VALUES(?,?,?,?,'新的理由',?,?,'pending',?)`, message, m.id, reason, scene.said, scene.said, userMessage, now)
    sql.exec(`INSERT INTO lab_condition(condition_id,matter_id,label,value_a,value_b,status,origin,sort_order,created_at,updated_at)
      VALUES(?,?,'另一条件','是','否','candidate','ai',1,?,?)`,uuidv7(),m.id,now,now)
    sql.exec(`INSERT INTO condition_effect(condition_id,route_id,value,effect,note,origin,updated_at)
      VALUES(?,?,1,'favor','满足该条件','user',?)`,condition,route,now)
    sql.exec(`INSERT INTO gen_task(task_id,user_id,matter_id,call_kind,purpose,chain_id,chain_step,status,max_attempts,deadline_at,created_at,updated_at)
      SELECT ?,user_id,matter_id,'A2','material_check',?,'A2','pending',1,?,?,? FROM matter_state WHERE matter_id=?`,
      task, uuidv7(), now + 60_000, now, now, m.id)

    sql.exec(`INSERT OR REPLACE INTO checklist_item(matter_id,slot,value_text,status,origin,source_message_id,note_status,updated_at)
      VALUES(?,'limit',?,'confirmed','note',?,'answered',?)`,m.id,scene.said,userMessage,now)
    const projected = JSON.parse(JSON.stringify(projectMatter(sql, m.id, 0))) as Record<string, unknown>
    // 补丁在同一事务里生成并撤掉假任务，避免 DO 去执行它。
    sql.exec('DELETE FROM gen_task WHERE task_id=?', task)
    appendMatterEvent(sql, m.id, 'patch', { set: projected })
    return projected
  })

  expect(Object.keys(fields).sort()).toEqual([...everyField].sort())
  // seq 取调用方传入值，cursor 在线上固定为 0。
  for (const key of everyField.filter(key => key !== 'seq' && key !== 'cursor')) {
    expect([undefined, null, false, 0, '', '[]', '{}'], key).not.toContain(
      typeof fields[key] === 'object' ? JSON.stringify(fields[key]) : fields[key])
  }
  expect((await delivered(m, since)).at(-1)!.set).toEqual(fields)
  expect((await delivered(m))[0]).toMatchObject({ type: 'snapshot', matter: { understanding: 65,
    understandingReason: assessment.understanding_reason, understandingEnough: true } })
}, 30_000)
