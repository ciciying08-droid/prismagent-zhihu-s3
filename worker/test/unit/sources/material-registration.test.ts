import { URL } from 'node:url'
import { readFileSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { pasteMaterial, readPastedLink } from '../../../src/modules/b4/material-command'
import { enqueueMaterialRechecks, finishMaterialCheck, materialSpec, registerMaterialBatch, reopenMaterialCheck } from '../../../src/modules/b4/material-check'
import { registerSearchItem, searchSummaryText } from '../../../src/modules/b4/materials'
import { projectClues } from '../../../src/modules/b1/core/projection'
import { uuidv7 } from '../../../src/lib/ids'
import { validateSubmission } from '../../../src/ai/attempt'
import { boardSpec, commitBoardNode } from '../../../src/modules/b3/board-nodes'
import type { A2, A3 } from '@prism/shared'
import type { SqlExecutor } from '../../../src/store/schema'

let db: DatabaseSync
const sql: SqlExecutor = {
  exec(query, ...params) {
    const rows = db.prepare(query).all(...params as SQLInputValue[])
    return { toArray: () => rows, one: () => rows[0] }
  },
}
beforeEach(() => {
  db = new DatabaseSync(':memory:')
  db.exec(readFileSync(new URL('../../../../scripts/sql/schema.sql', import.meta.url), 'utf8'))
  db.exec(readFileSync(new URL('../../../../scripts/sql/migrations/0005_chat_notes.sql', import.meta.url), 'utf8'))
  db.exec(readFileSync(new URL('../../../../scripts/sql/migrations/0006_evidence_headline.sql', import.meta.url), 'utf8'))
  db.exec(readFileSync(new URL('../../../../scripts/sql/migrations/0007_claim_revision.sql', import.meta.url), 'utf8'))
  db.exec(readFileSync(new URL('../../../../scripts/sql/migrations/0008_matter_ledger.sql', import.meta.url), 'utf8'))
  db.exec(readFileSync(new URL('../../../../scripts/sql/migrations/0009_ledger_dialogue.sql', import.meta.url), 'utf8'))
})
afterEach(() => db.close())

const scenarios = [
  ['career', '原团队每周带教', '今年照旧'],
  ['research', '上届研究生获准使用样本', '今年可直接招募'],
] as const
function setup(scenario: string, topic: string, second: string) {
  db.prepare('INSERT INTO matter_state(matter_id,user_id,topic,original_topic,scenario,created_at,updated_at) VALUES(?,?,?,?,?,1,1)')
    .run('m','u',topic,topic,scenario)
  const claim = db.prepare(`INSERT INTO strata_node(node_id,matter_id,layer,origin,depth,status,visibility,text,created_at,updated_at)
    VALUES(?,'m','claim','user','surface','accepted','visible',?,1,1)`)
  claim.run('c1', topic)
  claim.run('c2', second)
}

it.each(scenarios)('%s 后贴材料只进自己的核对任务，重复组装与后贴材料保持隔离', (scenario, topic, second) => {
  setup(scenario, topic, second)
  const paste = (text: string) => pasteMaterial({ sql, userId: 'u', scopeId: 'm', matterId: 'm',
    now: Date.now(), requestId: uuidv7(), command: { type: 'material', text } }).data
  const first = paste(topic), later = paste(second)
  expect(first.taskId).toEqual(expect.any(String))
  expect(first.taskId).not.toBe(later.taskId)
  const spec = materialSpec(sql, 'm', String(first.taskId), 'run1')
  expect(spec.manifest.materials).toEqual([first.evidenceId])
  expect(materialSpec(sql, 'm', String(first.taskId), 'run2').manifest).toEqual(spec.manifest)
  const item = { material_id: String(first.evidenceId), claim_id: 'c2', relation: 'contradicts' as const, headline: '材料要点',
    quote: topic, supports: '去年的情况', does_not_support: second, missing_conditions: ['今年的安排'], object_scope: '上一届' }
  finishMaterialCheck(sql, 'm', String(first.taskId), { items: [item] })
  expect(sql.exec('SELECT node_id FROM node_material WHERE evidence_id=?', first.evidenceId).toArray()).toEqual([{ node_id: 'c2' }])
  expect(sql.exec('SELECT review_status FROM evidence_relation WHERE evidence_id=?', later.evidenceId).one().review_status).toBe('needs_review')
})

it.each(scenarios)('%s 外部材料未取得摘引许可时仅保留来源信息，发布时间未知留空', (scenario, topic, second) => {
  setup(scenario, topic, second)
  const card = registerSearchItem(sql, 'm', 'web', { contentId: 'method', title: topic, summary: second,
    author: '作者', url: 'https://example.org/method', editedAt: 1700000000 }, 1700000001000)
  expect(sql.exec('SELECT card_status,quote_text,user_text,is_sample FROM evidence WHERE evidence_id=?', card.evidenceId).one())
    .toEqual({ card_status: 'summary_only', quote_text: null, user_text: null, is_sample: 0 })
  expect(sql.exec('SELECT published_at FROM material_source WHERE source_id=?', card.sourceId).one().published_at).toBeNull()
})

it('知乎摘要只进入已有任务的模型上下文，关系入库时仍保留空引文', () => {
  setup('research', '上届获准使用样本', '今年可直接招募')
  const insertTask = db.prepare(`INSERT INTO gen_task(task_id,user_id,matter_id,call_kind,purpose,chain_id,chain_step,status,
    max_attempts,deadline_at,created_at,updated_at) VALUES(?,'u','m',?,?,'chain',?,'pending',2,100,1,1)`)
  insertTask.run('a2', 'A2', 'material_check', 'A2')
  insertTask.run('a3', 'A3', 'board_nodes', 'A3_1')
  sql.exec("UPDATE strata_node SET said='reason' WHERE node_id='c1'")
  const summary = '上届<em>两组</em>受访者由学院协调，仅可用于当学期的课程研究。'
  const { evidenceId } = registerSearchItem(sql, 'm', 'zhihu', { contentId: 'z-1', summary, title: '样本招募',
    author: '作者', url: 'https://www.zhihu.com/question/123/answer/456', editedAt: null }, 2)
  expect(registerMaterialBatch(sql, 'm', 'a2', 2)).toBe(1)
  const text = searchSummaryText(summary)
  const summaries = new Map([[evidenceId, text]])
  const a2 = materialSpec(sql, 'm', 'a2', 'run2', summaries)
  const a3 = boardSpec(sql, 'm', 'a3', 'run3', 1, undefined, undefined, summaries)
  const block = { id: evidenceId, text, transient: true, attrs: { title: '样本招募', content: 'search_summary' } }
  expect(a2.blocks).toEqual([expect.objectContaining({ ...block, attrs: expect.objectContaining(block.attrs) })])
  expect(a3.blocks).toContainEqual(a2.blocks[0])
  expect(a3.manifest.reasons).toEqual(a3.ids?.reasons)
  expect(a3.manifest.reasons).toEqual(['c1'])
  expect(a3.state).toMatchObject({ existing_nodes: [expect.objectContaining({ id: 'c1', said: 'reason' }),
    expect.objectContaining({ id: 'c2' })] })
  expect(materialSpec(sql, 'm', 'a2', 'cold-run').blocks[0].text).toBe('')

  const item = { material_id: evidenceId, claim_id: 'c1', relation: 'supports', headline: '材料要点', quote: text,
    supports: '该回答提到校方曾协助招募', does_not_support: '今年做法相同', missing_conditions: [], object_scope: '上一届' } satisfies A2['items'][number]
  expect(validateSubmission(a2, { items: [{ ...item, supports: text }] }).issues).toEqual(['items[0].supports: forbidden_wording'])
  const checked = validateSubmission(a2, { items: [item] })
  const safe = { items: [{ ...item, quote: '' }] }
  expect(checked).toEqual({ output: safe, checkedSearchQuotes: [0] })
  expect(finishMaterialCheck(sql, 'm', 'a2', safe, a2, checked.checkedSearchQuotes)).toBe(1)
  expect(sql.exec('SELECT relation,review_status,supports_text FROM evidence_relation').one())
    .toEqual({ relation: 'supports', review_status: 'valid', supports_text: item.supports })
  expect(sql.exec('SELECT quote_text,user_text FROM evidence WHERE evidence_id=?', evidenceId).one())
    .toEqual({ quote_text: null, user_text: null })
  expect(JSON.stringify(projectClues(sql, 'm'))).not.toContain(text)
})

it('A3 的逐条写入和批量校验使用相同的修复规则', () => {
  setup('research', '上届获准使用样本', '今年可直接招募')
  const paste = pasteMaterial({ sql, userId: 'u', scopeId: 'm', matterId: 'm', now: 2, requestId: uuidv7(),
    command: { type: 'material', text: '用户粘贴的附加材料' } }).data
  const spec = boardSpec(sql, 'm', String(paste.taskId), 'run3', 2)
  spec.blocks = [...spec.blocks, { tag: 'user_said', id: 'm_1', text: '我想复用现有样本。' }]
  const node = { kind: 'cause', depth: 'surface', layer_hint: 'assumption', text: '复用现有样本', quote: '我想复用现有样本',
    reason_id: 'r_guessed', depends_on_condition: { condition_id:'',effects:[],label: '', values: [] }, material_ids: ['src_unknown'],
    basis_ids: ['m_1', 'c1'], how_to_verify: '' } satisfies A3['nodes'][number]
  const blind = { ...node, kind: 'blind', text: '没有依据的盲点', quote: '', basis_ids: ['m_1'] }
  expect(validateSubmission(spec, { nodes: [node, blind] }).output)
    .toEqual({ nodes: [{ ...node, reason_id: '', material_ids: [], basis_ids: ['c1'] }] })
  commitBoardNode(sql, 'm', String(paste.taskId), spec, node)
  commitBoardNode(sql, 'm', String(paste.taskId), spec, blind)
  const result = sql.exec("SELECT node_id,text FROM strata_node WHERE origin='ai'").toArray()
  expect(result).toEqual([{ node_id: expect.any(String), text: node.text }])
  expect(sql.exec('SELECT target_node_id FROM node_basis WHERE node_id=?', result[0].node_id).toArray()).toEqual([{ target_node_id: 'c1' }])
})

it('A3 按类型分层，只给候选变量登记条件', () => {
  setup('research', '上届获准使用样本', '今年可直接招募')
  const paste = pasteMaterial({ sql, userId: 'u', scopeId: 'm', matterId: 'm', now: 2, requestId: uuidv7(),
    command: { type: 'material', text: '用户粘贴的附加材料' } }).data
  const task = String(paste.taskId)
  sql.exec(`INSERT INTO matter_route(route_id,matter_id,label,status,origin,sort_order,created_at,updated_at)
    VALUES('route','m','复用样本','accepted','user',0,1,1)`)
  const spec = boardSpec(sql, 'm', task, 'run3', 2)
  spec.blocks = [...spec.blocks, { tag: 'user_said', id: 'm_1', text: '我想复用现有样本。' }]
  const assumption = { kind: 'cause', layer_hint: 'assumption', depth: 'middle', text: '现有样本仍能用于当前方案',
    quote: '我想复用现有样本', reason_id: '', basis_ids: ['c1'], material_ids: [], how_to_verify: '',
    depends_on_condition: { condition_id:'',effects:[],label: '样本仍有效', values: ['有效', '失效'] } } satisfies A3['nodes'][number]
  const blind = { ...assumption, kind: 'blind', layer_hint: 'variable', text: '可能漏算重新招募的耗时' }
  const variable = { ...assumption, layer_hint: 'variable', text: '招募周期决定能否如期交付',
    depends_on_condition: { condition_id:'',effects:[
      {route_id:'route',value_index:0,effect:'favor',note:'可以如期交付'},
      {route_id:'route',value_index:1,effect:'against',note:'工期可能不足'},
    ],label: '招募周期', values: ['两周内', '超过两周'] } }
  const route = { ...variable, kind: 'route', text: '重新招募样本' }
  for (const node of [assumption, blind, variable, route]) commitBoardNode(sql, 'm', task, spec, node)

  const rows = sql.exec("SELECT text,layer,condition_id,visibility FROM strata_node WHERE origin='ai' ORDER BY ordinal").toArray()
  expect(rows).toEqual([
    { text: assumption.text, layer: 'assumption', condition_id: null, visibility: 'visible' },
    { text: blind.text, layer: 'blindspot', condition_id: null, visibility: 'pending_review' },
    { text: variable.text, layer: 'variable', condition_id: expect.any(String), visibility: 'visible' },
  ])
  expect(sql.exec('SELECT label,value_a,value_b FROM lab_condition').toArray())
    .toEqual([{ label: '招募周期', value_a: '两周内', value_b: '超过两周' }])
  expect(projectClues(sql, 'm').find(n => n.text === variable.text)).toMatchObject({
    layer: 'variable', condition: rows[2].condition_id, conditionLabel: '招募周期', conditionOptions: ['两周内', '超过两周'],
  })
})

it.each(scenarios)('%s 所贴引句和来源链接逐字命中才升为已核对，页面其他段落不会写入', async (scenario, topic, second) => {
  setup(scenario, topic, second)
  const url = 'https://example.org/source'
  const pasted = pasteMaterial({ sql, userId: 'u', scopeId: 'm', matterId: 'm', now: Date.now(), requestId: uuidv7(),
    command: { type: 'material', text: topic + '\n' + url } })
  expect(pasted.read).toBeDefined()
  const page = '不相关的页首\n' + topic + '\n不相关的页尾'
  const outcome = await readPastedLink(sql, 'm', pasted.read!, async () => new Response(page, { headers: { 'content-type': 'text/plain' } }))
  expect(outcome).toBe('verified')
  expect(sql.exec('SELECT card_status,quote_text,user_text FROM evidence WHERE evidence_id=?', pasted.data.evidenceId).one())
    .toEqual({ card_status: 'verified', quote_text: topic, user_text: topic })
  expect(JSON.stringify(sql.exec('SELECT payload_json FROM event_log').toArray())).not.toContain('不相关的页尾')
})

it.each(scenarios)('%s 读页仅处理先前登记的来源，返回时再次核对事项访问状态', async (scenario, topic, second) => {
  setup(scenario, topic, second)
  const paste = (text: string) => pasteMaterial({ sql, userId: 'u', scopeId: 'm', matterId: 'm',
    now: Date.now(), requestId: uuidv7(), command: { type: 'material', text } })
  const a = paste('https://example.org/first').read!
  const b = paste('https://example.org/second').read!
  let calls = 0
  const fetcher = async () => { calls++; return new Response('公开信息', { headers: { 'content-type': 'text/plain' } }) }
  expect(await readPastedLink(sql, 'm', { ...a, sourceId: b.sourceId }, fetcher)).toBe('gone')
  expect(await readPastedLink(sql, 'm', a, fetcher, async () => false)).toBe('gone')
  expect(calls).toBe(0)
  let active = true
  expect(await readPastedLink(sql, 'm', a, async () => { active = false; return fetcher() }, async () => active)).toBe('gone')
  expect(calls).toBe(1)
  expect(sql.exec('SELECT DISTINCT fetch_status FROM material_source').toArray()).toEqual([{ fetch_status: 'not_fetched' }])
})

it.each(scenarios)('%s 无可核对句子时保留原来源，失败重试复用同一编号', (scenario, topic, second) => {
  setup(scenario, topic, second)
  const data = pasteMaterial({ sql, userId: 'u', scopeId: 'm', matterId: 'm', now: Date.now(), requestId: uuidv7(),
    command: { type: 'material', text: 'https://example.org/guide' } }).data
  const taskId = String(data.taskId)
  const manifest = materialSpec(sql, 'm', taskId, 'attempt').manifest
  const item = { material_id: String(data.evidenceId), claim_id: 'c2', relation: 'supports' as const, headline: '材料要点',
    quote: '', supports: '未经核对', does_not_support: '', missing_conditions: [], object_scope: '' }
  expect(finishMaterialCheck(sql, 'm', taskId, { items: [item] })).toBe(0)
  expect(sql.exec('SELECT claim_node_id,relation,review_status,supports_text FROM evidence_relation').one())
    .toEqual({ claim_node_id: 'c1', relation: 'undetermined', review_status: 'invalid', supports_text: '' })
  reopenMaterialCheck(sql, 'm', taskId)
  expect(sql.exec('SELECT review_status FROM evidence_relation').one().review_status).toBe('needs_review')
  expect(materialSpec(sql, 'm', taskId, 'retry').manifest).toEqual(manifest)
})

it.each(scenarios)('%s 语义不同的来源分别登记，跟踪参数变动复用已登记编号，样本显式标注', (scenario, topic, second) => {
  setup(scenario, topic, second)
  const store = (url: string, contentId: string) => registerSearchItem(sql, 'm', 'zhihu',
    { title: '答复', summary: topic + '。' + second + '。', url, contentId, author: '合成作者', editedAt: null }, 1, { sample: true })
  const first = store('https://example.org/post?id=1&utm_source=s', 'one')
  expect(store('https://example.org/post?utm_source=t&id=1', 'one')).toEqual(first)
  expect(store('https://example.org/post?id=2', 'two').evidenceId).not.toBe(first.evidenceId)
  expect(sql.exec('SELECT quote_text,is_sample FROM evidence WHERE evidence_id=?', first.evidenceId).one())
    .toEqual({ quote_text: topic + '。', is_sample: 1 })
})

it.each(scenarios)('%s 知乎与全网检索返回同一网址时合并为一张卡', (scenario, topic, second) => {
  setup(scenario, topic, second)
  const item = (contentId: string) => ({ title: '答复', summary: topic + '。', url: 'https://www.zhihu.com/question/1/answer/2?utm_source=web',
    contentId, author: '合成作者', editedAt: null })
  const zhihu = registerSearchItem(sql, 'm', 'zhihu', item('z'), 1)
  expect(registerSearchItem(sql, 'm', 'web', item('w'), 1)).toEqual(zhihu)
  expect(Number(sql.exec("SELECT count(*) AS n FROM evidence WHERE source_message_id IS NULL").one().n)).toBe(1)
})

it.each(scenarios)('%s 核对中用户改写了主张，返回的旧结论无法成为新主张的支持材料', (scenario, topic, second) => {
  setup(scenario, topic, second)
  const data = pasteMaterial({ sql, userId: 'u', scopeId: 'm', matterId: 'm', now: Date.now(), requestId: uuidv7(),
    command: { type: 'material', text: topic } }).data
  const task = String(data.taskId)
  const spec = materialSpec(sql, 'm', task, 'pending')
  sql.exec("UPDATE strata_node SET text=?,revision=revision+1 WHERE node_id='c1'", second)
  const item = { material_id: String(data.evidenceId), claim_id: 'c1', relation: 'supports' as const, headline: '材料要点', quote: topic,
    supports: '旧主张', does_not_support: '', missing_conditions: [], object_scope: '' }
  expect(finishMaterialCheck(sql, 'm', task, { items: [item] }, spec)).toBe(0)
  expect(sql.exec('SELECT relation,review_status,claim_revision FROM evidence_relation').one()).toEqual({ relation: 'undetermined', review_status: 'needs_review', claim_revision: 1 })
})

it.each(scenarios)('%s 材料只投影给本主张和依据唯一的下游节点，多主张或无依据时无法判断', (scenario, topic, second) => {
  setup(scenario, topic, second)
  const { taskId, evidenceId } = pasteMaterial({ sql, userId: 'u', scopeId: 'm', matterId: 'm', now: 123, requestId: uuidv7(),
    command: { type: 'material', text: topic } }).data
  for (const [nodeId, targets] of Object.entries({ one: ['c1'], both: ['c1','c2'], neither: [] })) {
    sql.exec(`INSERT INTO strata_node(node_id,matter_id,layer,depth,origin,text,status,visibility,created_at,updated_at)
      VALUES(?,'m','evidence','middle','ai',?,'candidate','visible',2,2)`, nodeId, nodeId)
    sql.exec('INSERT INTO node_material VALUES(?,?)', nodeId, evidenceId)
    for (const target of targets) sql.exec("INSERT INTO node_basis VALUES(?,?,'basis')", nodeId, target)
  }
  const card = (id: string) => (projectClues(sql, 'm', id)[0].materials as Record<string, unknown>[])[0]
  sql.exec("UPDATE evidence_relation SET supports_text='旧缓存' WHERE task_id=?", taskId)
  expect(card('c1')).toMatchObject({ status: '用户转述', excerpt: topic, quote: '', supports: '', limit: '' })
  expect(card('one').relation).toBeUndefined()
  expect(card('c1').published).toBeUndefined()
  const values = { material_id: String(evidenceId), quote: topic, missing_conditions: [], object_scope: '' }
  finishMaterialCheck(sql, 'm', String(taskId), { items: [
    { ...values, claim_id: 'c1', relation: 'supports', headline: '材料要点', supports: topic, does_not_support: '只适用于去年' },
    { ...values, claim_id: 'c2', relation: 'contradicts', headline: '材料要点', supports: '原假设不成立', does_not_support: second },
  ] })
  sql.exec("INSERT INTO node_basis VALUES('one','c1','reason')")
  sql.exec("INSERT INTO node_basis VALUES('c2','c1','basis')")
  expect(card('one')).toMatchObject({ relation: '支持', supports: topic, limit: '只适用于去年' })
  expect(card('c2')).toMatchObject({ relation: '反驳', supports: '原假设不成立', limit: second })
  for (const id of ['both','neither']) expect(card(id)).toMatchObject({ relation: '无法判断', supports: '', limit: '' })
  sql.exec("UPDATE material_source SET published_at=1234567890123")
  expect(card('one').published).toBe(1234567890123)
})

it.each(scenarios)('%s 独立粘贴只核对仍可见的本人原始主张，重试可使用本人的改写', (scenario, topic, second) => {
  setup(scenario, topic, second)
  sql.exec("UPDATE strata_node SET origin='ai',original_text=text,status='edited' WHERE node_id='c2'")
  const paste = () => pasteMaterial({ sql, userId: 'u', scopeId: 'm', matterId: 'm', requestId: uuidv7(),
    now: Date.now(), command: { type: 'material', text: topic } }).data
  const data = paste()
  const task = String(data.taskId)
  expect(materialSpec(sql, 'm', task, 'attempt').manifest.nodes).toEqual(['c1'])
  sql.exec("UPDATE strata_node SET original_text=text,text='本人改写',status='edited',revision=revision+1 WHERE node_id='c1'")
  const retry = materialSpec(sql, 'm', task, 'retry')
  expect(retry.state).toMatchObject({ claims: [{ id: 'c1', text: '本人改写' }] })
  expect(JSON.stringify(retry)).not.toContain(second)
  const item = { material_id: String(data.evidenceId), claim_id: 'c2', relation: 'supports' as const, headline: '材料要点',
    quote: topic, supports: '无权限的目标', does_not_support: '', missing_conditions: [], object_scope: '' }
  expect(finishMaterialCheck(sql, 'm', task, { items: [item] }, retry)).toBe(0)
  sql.exec("UPDATE strata_node SET status='irrelevant' WHERE node_id='c1'")
  expect(paste().taskId).toBeUndefined()
})

it('A2 复核失败保留旧版本，后续可以重试但总次数受限', () => {
  setup('research','原方案','备选方案')
  const { taskId, evidenceId } = pasteMaterial({ sql, userId:'u', scopeId:'m', matterId:'m', now:10, requestId:uuidv7(),
    command:{ type:'material', text:'有一份材料' } }).data
  const item: A2['items'][number] = { material_id:String(evidenceId), claim_id:'c1', relation:'supports', headline:'来源',
    quote:'有一份材料', supports:'支持旧方案', does_not_support:'', missing_conditions:[], object_scope:'' }
  expect(finishMaterialCheck(sql,'m',String(taskId),{ items:[item] })).toBe(1)
  sql.exec("UPDATE gen_task SET status='completed' WHERE task_id=?",taskId)
  sql.exec("UPDATE strata_node SET text='新方案',revision=2 WHERE node_id='c1'")
  enqueueMaterialRechecks(sql,'m',11)
  const task = String(sql.exec('SELECT recheck_task_id FROM evidence_relation').one().recheck_task_id)
  const spec = materialSpec(sql,'m',task,'run')
  expect(finishMaterialCheck(sql,'m',task,{ items:[] },spec,[],undefined,false)).toBe(0)
  expect(sql.exec('SELECT claim_revision,review_status FROM evidence_relation').one()).toEqual({ claim_revision:1, review_status:'valid' })
  expect(projectClues(sql,'m')[0].materials).toMatchObject([{relation:'待复核'}])
  sql.exec("UPDATE gen_task SET status='failed',attempt_count=1 WHERE task_id=?",task)
  enqueueMaterialRechecks(sql,'m',12,task)
  expect(sql.exec('SELECT status FROM gen_task WHERE task_id=?',task).one().status).toBe('failed')
  enqueueMaterialRechecks(sql,'m',13)
  expect(sql.exec('SELECT status,attempt_count,max_attempts FROM gen_task WHERE task_id=?',task).one())
    .toEqual({status:'pending',attempt_count:1,max_attempts:2})
  sql.exec("UPDATE gen_task SET status='failed',attempt_count=max_attempts WHERE task_id=?",task)
  enqueueMaterialRechecks(sql,'m',14)
  expect(sql.exec('SELECT COUNT(*) AS n FROM gen_task').one().n).toBe(2)
  expect(sql.exec('SELECT status FROM gen_task WHERE task_id=?',task).one().status).toBe('failed')
  sql.exec("UPDATE strata_node SET text='更新的方案',revision=3 WHERE node_id='c1'")
  enqueueMaterialRechecks(sql,'m',15)
  expect(sql.exec('SELECT COUNT(*) AS n FROM gen_task').one().n).toBe(3)
})
