// T-BOARD 验收：证据面板扩到 20 条、A2 对照主张带角色、headline 入库并投影到前端。
import { URL } from 'node:url'
import { readFileSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { A2 } from '@prism/shared'
import { validateToolOutput } from '@prism/shared'
import { BOARD_MATERIALS, MATERIALS_PER_CALL, enqueueRemainingMaterials, finishMaterialCheck, materialSpec,
  registerMaterialBatch } from '../../../src/modules/b4/material-check'
import { registerSearchItem, searchSummaryText } from '../../../src/modules/b4/materials'
import { projectClues } from '../../../src/modules/b1/core/projection'
import { validateSubmission } from '../../../src/ai/attempt'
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

const SCENARIOS = [
  ['career', '要不要从运营转产品', ['转岗做产品经理', '留在运营岗深耕'], '产品岗长期空间更大', '没学过产品方法'],
  ['research', '毕业课题选哪个方向', ['做大模型应用课题', '继续做传统机器学习'], '大模型方向对找工作更有帮助', '实验室只有两张显卡'],
] as const

function setup(scenario: string, topic: string, routes: readonly string[], reason: string, limit: string) {
  db.prepare('INSERT INTO matter_state(matter_id,user_id,topic,original_topic,scenario,created_at,updated_at) VALUES(?,?,?,?,?,1,1)')
    .run('m', 'u', topic, topic, scenario)
  const node = db.prepare(`INSERT INTO strata_node(node_id,matter_id,layer,kind,origin,said,depth,status,visibility,text,is_lean,created_at,updated_at)
    VALUES(?,'m','claim',?,'user',?,'surface','candidate','visible',?,?,?,?)`)
  node.run('route-a', 'route', 'route', routes[0], 0, 1, 1)
  node.run('route-b', 'route', 'route', routes[1], 1, 2, 2)
  node.run('reason', 'cause', 'reason', reason, 0, 3, 3)
  node.run('limit', 'cause', 'limit', limit, 0, 4, 4)
}

function task(id: string, chain: string | null = 'chain') {
  db.prepare(`INSERT INTO gen_task(task_id,user_id,matter_id,call_kind,purpose,chain_id,chain_step,status,
    max_attempts,deadline_at,created_at,updated_at) VALUES(?,'u','m','A2','material_check',?,?,'pending',2,100,1,1)`)
    .run(id, chain, chain ? 'A2' : null)
}

function search(count: number) {
  return Array.from({ length: count }, (_, i) => registerSearchItem(sql, 'm', i % 2 ? 'web' : 'zhihu', {
    contentId: 'z-' + i, title: '经验 ' + i, summary: '第 ' + i + ' 位回答者讲了自己转岗的经历。', author: '作者',
    url: 'https://www.zhihu.com/question/1/answer/' + i, editedAt: null }, 10 + i).evidenceId)
}

const registered = (taskId: string) => sql.exec(
  'SELECT COUNT(DISTINCT evidence_id) AS n FROM evidence_relation WHERE task_id=?', taskId).one().n

it('每批 A2 最多 10 条，剖面最多登记 20 条', () => {
  expect(MATERIALS_PER_CALL).toBe(10)
  expect(BOARD_MATERIALS).toBe(20)
})

it.each(SCENARIOS)('%s 20 条检索材料分两批登记，每张只进一批', (scenario, topic, routes, reason, limit) => {
  setup(scenario, topic, routes, reason, limit)
  task('a2-1'); task('a2-2')
  const ids = search(20)
  expect(registerMaterialBatch(sql, 'm', 'a2-1', 100)).toBe(10)
  expect(registerMaterialBatch(sql, 'm', 'a2-2', 100)).toBe(10)
  expect(registered('a2-1')).toBe(10)
  expect(registered('a2-2')).toBe(10)
  const all = sql.exec('SELECT DISTINCT evidence_id FROM evidence_relation').toArray().map(row => row.evidence_id)
  expect(all.sort()).toEqual([...ids].sort())
  expect(materialSpec(sql, 'm', 'a2-1', 'run').manifest.materials).toHaveLength(10)
})

it.each(SCENARIOS)('%s 续批也处理剩下的检索材料', (scenario, topic, routes, reason, limit) => {
  setup(scenario, topic, routes, reason, limit)
  task('a2-1')
  search(13)
  expect(registerMaterialBatch(sql, 'm', 'a2-1', 100)).toBe(10)
  enqueueRemainingMaterials(sql, 'm', 'a2-1')
  const next = sql.exec("SELECT task_id FROM gen_task WHERE task_id<>'a2-1' AND call_kind='A2'").toArray()
  expect(next).toHaveLength(1)
  expect(registered(String(next[0].task_id))).toBe(3)
})

it.each(SCENARIOS)('%s A2 对照原始主张、当前倾向和已确认理由，角色写明且理由按编号引用', (scenario, topic, routes, reason, limit) => {
  setup(scenario, topic, routes, reason, limit)
  task('a2-1')
  search(1)
  registerMaterialBatch(sql, 'm', 'a2-1', 100)
  const spec = materialSpec(sql, 'm', 'a2-1', 'run')
  const state = spec.state as { topic: string; claims: { id: string; role: string; text: string }[] }
  expect(state.topic).toBe(topic)
  expect(state.claims.map(({ id, role, text }) => ({ id, role, text }))).toEqual([
    { id: 'route-b', role: '当前倾向', text: routes[1] },
    { id: 'reason', role: '理由', text: reason },
    { id: 'route-a', role: '可选方向', text: routes[0] },
  ])
  expect(spec.manifest.nodes).toEqual(['route-b', 'reason', 'route-a'])
  expect(spec.instructions).toMatch(/headline/)
  expect(spec.instructions).toMatch(/当前倾向/)
})

it('只有原话主题时，原始主张就是对照对象', () => {
  db.prepare('INSERT INTO matter_state(matter_id,user_id,topic,original_topic,scenario,created_at,updated_at) VALUES(?,?,?,?,?,1,1)')
    .run('m', 'u', '要不要读博', '要不要读博', 'research')
  db.prepare(`INSERT INTO strata_node(node_id,matter_id,layer,kind,origin,depth,status,visibility,text,created_at,updated_at)
    VALUES('topic','m','claim','cause','user','surface','candidate','visible','要不要读博',1,1)`).run()
  task('a2-1')
  search(1)
  registerMaterialBatch(sql, 'm', 'a2-1', 100)
  const state = materialSpec(sql, 'm', 'a2-1', 'run').state as { claims: { id: string; role: string }[] }
  expect(state.claims.map(({ id, role }) => ({ id, role }))).toEqual([{ id: 'topic', role: '原始主张' }])
})

it.each(SCENARIOS)('%s headline 写入 evidence_relation 并投影为卡片标题，超过 20 字截断', (scenario, topic, routes, reason, limit) => {
  setup(scenario, topic, routes, reason, limit)
  task('a2-1')
  const [id] = search(1)
  registerMaterialBatch(sql, 'm', 'a2-1', 100)
  const summary = searchSummaryText('第 0 位回答者讲了自己转岗的经历。')
  const spec = materialSpec(sql, 'm', 'a2-1', 'run', new Map([[id, summary]]))
  const long = '一位回答者转岗半年后又回到原岗位的完整经历与反思'
  const item = { material_id: id, claim_id: 'route-b', relation: 'contradicts', headline: long,
    supports: '有人转岗后不适应', does_not_support: '你也会不适应', missing_conditions: ['所在团队'], quote: summary,
    object_scope: '一位回答者' } satisfies A2['items'][number]
  expect(validateToolOutput('A2', { items: [item] }).ok).toBe(true)
  const { headline: _, ...withoutHeadline } = item
  expect(validateToolOutput('A2', { items: [withoutHeadline] }).ok).toBe(false)
  const checked = validateSubmission(spec, { items: [item] })
  expect(checked.checkedSearchQuotes).toEqual([0])
  expect(finishMaterialCheck(sql, 'm', 'a2-1', checked.output as A2, spec, checked.checkedSearchQuotes)).toBe(1)
  const stored = String(sql.exec('SELECT headline_text FROM evidence_relation WHERE evidence_id=?', id).one().headline_text)
  expect(Array.from(stored)).toHaveLength(20)
  expect(stored.endsWith('…')).toBe(true)
  const lean = projectClues(sql, 'm').find(clue => clue.id === 'route-b') as { materials: Record<string, unknown>[] }
  expect(lean.materials[0]).toMatchObject({ id, relation: '反驳', headline: stored, missing: ['所在团队'], scope: '一位回答者',
    supports: '有人转岗后不适应', limit: '你也会不适应' })
})

it('headline 照抄搜索摘要时只丢这一项', () => {
  setup(...SCENARIOS[0])
  task('a2-1')
  const [id] = search(1)
  registerMaterialBatch(sql, 'm', 'a2-1', 100)
  const summary = searchSummaryText('第 0 位回答者讲了自己转岗的经历。')
  const spec = materialSpec(sql, 'm', 'a2-1', 'run', new Map([[id, summary]]))
  const item = { material_id: id, claim_id: 'route-b', relation: 'supports', headline: summary,
    supports: '有人转岗', does_not_support: '', missing_conditions: [], quote: '', object_scope: '' } satisfies A2['items'][number]
  expect(validateSubmission(spec, { items: [item] }).issues).toEqual(['items[0].headline: forbidden_wording'])
})
