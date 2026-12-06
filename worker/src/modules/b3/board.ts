import { CURRENT_TOPIC, topicBasis } from '../b1/core/topic-revision'
import { materializeDialogueReasonNodes } from '../b2/ledger-ops'
import { syncRouteNodes } from '../b5/route-ledger'
import { reopenMaterialCheck } from '../b4/material-check'
// T07 公开 `board` 命令（04 §4.3）：理解度门槛、建链、程序表层节点、重发与重试。
// 模型步骤（A2、A3_1、A3_2、A4）只登记 gen_task；由 MatterRuns 在装配后逐步执行。

import { boardEligible, understoodChecklist } from '../b2/checklist'
import { slots } from '@prism/shared/domain/rules'
import { ApiError } from '../../lib/errors'
import { uuidv7 } from '../../lib/ids'
import { CALL_POLICY } from '../../ai/config'
import type { SqlExecutor } from '../../store/schema'
import { assertCommandFields, eventPatch, type CommandContext, type CommandResult } from '../b1/core/command'
import { appendMatterEvent } from '../b1/core/events'
import { projectClues, projectGeneration } from '../b1/core/projection'

type Step = { step: 'A2' | 'A3_1' | 'A3_2' | 'A4'; kind: 'A2' | 'A3' | 'A4'; purpose: string }
const CHAIN: readonly Step[] = [
  { step: 'A2', kind: 'A2', purpose: 'material_check' },
  { step: 'A3_1', kind: 'A3', purpose: 'board_nodes' },
  { step: 'A3_2', kind: 'A3', purpose: 'board_nodes' },
  { step: 'A4', kind: 'A4', purpose: 'blind_review' },
]

const ACTIVE = "('pending','running','uncertain')"

/** 程序表层节点：用户已确认的方向、理由、限制（03 §5.3：`origin='user'`，不属于任何生成任务）。 */
const SURFACE = [
  { slot: 'reason', said: 'reason', kind: 'cause' },
  { slot: 'limit', said: 'limit', kind: 'cause' },
] as const

function latestChain(sql: SqlExecutor, matterId: string): string | undefined {
  const row = sql.exec(`SELECT chain_id FROM gen_task WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND chain_id IS NOT NULL
    ORDER BY created_at DESC, task_id DESC LIMIT 1`, matterId).toArray()[0]
  return row ? String(row.chain_id) : undefined
}

function assertMayStart(sql: SqlExecutor, matterId: string): void {
  const state = sql.exec('SELECT understanding FROM matter_state WHERE matter_id=?', matterId).one()
  if (!boardEligible(sql, matterId, Number(state.understanding))) {
    throw new ApiError(422, 'RULE_VIOLATION', '了解程度达到 60% 且认可至少一条当前题目的路线后，才能生成认知剖面。', { reason: 'understanding_below_threshold' })
  }
}

function writeSurfaceNodes(sql: SqlExecutor, matterId: string, now: number): void {
  const known = understoodChecklist(sql, matterId)
  syncRouteNodes(sql,matterId,now)
  const dialogueNodes = new Set<unknown>(materializeDialogueReasonNodes(sql,matterId,now))
  for (const node of projectClues(sql,matterId).filter(n => (n.routeId || dialogueNodes.has(n.id)) && !n.basedOnOldTopic)) {
    appendMatterEvent(sql,matterId,'node',{node},now)
  }
  for (const { slot, said, kind } of SURFACE) {
    const item = sql.exec(`SELECT value_text,source_message_id FROM checklist_item WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC}
      AND slot=? AND status='confirmed' AND origin<>'profile'`, matterId, slot).toArray()[0]
    if (!item) continue
    const value = Array.from(String(item.value_text).trim()).slice(0,2000).join('')
    if (!value || sql.exec(`SELECT 1 FROM strata_node WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND origin='user' AND said=? AND text=?`,
      matterId, said, value).toArray().length) continue
    const source = item.source_message_id ?? null
    const original = source ? sql.exec('SELECT text FROM message WHERE message_id=? AND matter_id=?', source, matterId).toArray()[0]?.text : value
    const id = uuidv7(now)
    sql.exec(`INSERT INTO strata_node(node_id,matter_id,layer,kind,depth,origin,said,text,quote,status,visibility,
      source_message_id,created_at,updated_at) VALUES(?,?,'claim',?,'surface','user',?,?,?,'candidate','visible',?,?,?)`,
    id, matterId, kind, said, value, String(original ?? value), source, now, now)
    appendMatterEvent(sql, matterId, 'node', { node: projectClues(sql, matterId, id)[0] }, now)
  }
  if (!sql.exec(`SELECT 1 FROM strata_node WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND layer='claim' AND origin='user' LIMIT 1`, matterId).toArray().length) {
    const topic = sql.exec(`SELECT message_id,text FROM message WHERE matter_id=? AND role='user' AND slot='topic'
      AND topic_revision=${CURRENT_TOPIC} ORDER BY rowid DESC LIMIT 1`, matterId).toArray()[0]
    if (topic) {
      const id = uuidv7(now)
      sql.exec(`INSERT INTO strata_node(node_id,matter_id,layer,kind,depth,origin,text,quote,status,visibility,
        source_message_id,created_at,updated_at) VALUES(?,?,'claim','cause','surface','user',?,?,'candidate','visible',?,?,?)`,
      id, matterId, Array.from(String(topic.text)).slice(0, 2000).join(''), topic.text, topic.message_id, now, now)
      appendMatterEvent(sql, matterId, 'node', { node: projectClues(sql, matterId, id)[0] }, now)
    }
  }
  // Pending slots are navigation targets, never claims for A2 or evidence for A4.
  for (const [slot,label] of Object.entries(slots)) {
    if (known[slot as keyof typeof slots]) continue
    const id = uuidv7(now)
    sql.exec(`INSERT INTO strata_node(node_id,matter_id,layer,kind,depth,origin,text,status,visibility,missing_slot,created_at,updated_at)
      VALUES(?,?,?,'cause','surface','pending',?,'candidate','visible',?,?,?)`, id, matterId,
    slot === 'experience' ? 'evidence' : 'claim', '待补充 · '+label, slot, now, now)
    appendMatterEvent(sql, matterId, 'node', { node: projectClues(sql, matterId, id)[0] }, now)
  }
}

/** Completed and degraded chains leave an actionable status for snapshots and watch. */
export function boardStatus(sql: SqlExecutor, matterId: string, chainId: string): string | undefined {
  const steps = sql.exec('SELECT chain_step,status FROM gen_task WHERE matter_id=? AND chain_id=?', matterId, chainId).toArray()
  if (!steps.length || steps.some(step => ['pending','running','uncertain'].includes(String(step.status)))) return
  const missing = sql.exec('SELECT is_missing_material FROM matter_state WHERE matter_id=?', matterId).one().is_missing_material
  const failed = steps.some(step => step.status === 'failed')
  const status = (failed ? '部分步骤失败，可以重试。' : '剖面已生成。') + (missing ? '可粘贴文字或链接补充材料。' : '')
  sql.exec('UPDATE matter_state SET status_text=? WHERE matter_id=?', status, matterId)
  return status
}

/** 每步的截止时间：A2 与 A3 第一批并行，A3 第二批、A4 依次排在其后（04 §1.7 的批次预算相加）。 */
function deadlines(now: number): Record<Step['step'], number> {
  const first = Math.max(CALL_POLICY.A2.timeoutMs, CALL_POLICY.A3.timeoutMs)
  return {
    A2: now + CALL_POLICY.A2.timeoutMs,
    A3_1: now + CALL_POLICY.A3.timeoutMs,
    A3_2: now + first + CALL_POLICY.A3.timeoutMs,
    A4: now + first + CALL_POLICY.A3.timeoutMs + CALL_POLICY.A4.timeoutMs,
  }
}

function createChain(context: CommandContext): string {
  const { sql, userId, now, requestId } = context
  const matterId = context.matterId!
  const chainId = uuidv7(now)
  const due = deadlines(now)
  for (const { step, kind, purpose } of CHAIN) {
    sql.exec(`INSERT INTO gen_task(task_id,user_id,matter_id,call_kind,purpose,chain_id,chain_step,trigger_request_id,status,
      max_attempts,deadline_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,'pending',?,?,?,?)`,
    uuidv7(now), userId, matterId, kind, purpose, chainId, step, requestId, CALL_POLICY[kind].maxAttempts, due[step], now, now)
  }
  writeSurfaceNodes(sql, matterId, now)
  sql.exec('UPDATE matter_state SET board_topic_revision=topic_basis_revision WHERE matter_id=?',matterId)
  return chainId
}

/** 链已完成时，只把 `failed` 的步骤重新排队，其余结果保持不变（04 §4.3 ③）。 */
function requeueFailed(sql: SqlExecutor, matterId: string, chainId: string, now: number): number {
  const due = deadlines(now)
  let count = 0
  for (const { step, kind } of CHAIN) {
    // A2 可有两批（剖面检索超过一批时），每批各自重跑。
    for (const row of sql.exec("SELECT task_id FROM gen_task WHERE chain_id=? AND chain_step=? AND status='failed'", chainId, step).toArray()) {
      sql.exec(`UPDATE gen_task SET status='pending',max_attempts=attempt_count+?,error_code=NULL,deadline_at=?,completed_at=NULL,updated_at=?
        WHERE task_id=?`, CALL_POLICY[kind].maxAttempts, due[step], now, String(row.task_id))
      if (step === 'A2') reopenMaterialCheck(sql, matterId, String(row.task_id))
      count += 1
    }
  }
  return count
}

export function startBoard(context: CommandContext, kv: DurableObjectStorage['kv']): CommandResult {
  assertCommandFields(context.command, ['type'])
  const { sql, now } = context
  const matterId = context.matterId!
  const existing = latestChain(sql, matterId)

  let chainId: string
  if (existing && sql.exec(`SELECT 1 FROM gen_task WHERE chain_id=? AND status IN ${ACTIVE} LIMIT 1`, existing).toArray().length) {
    chainId = existing // 链进行中：返回同一条链，不重复建。
  } else if (existing) {
    requeueFailed(sql, matterId, existing, now)
    chainId = existing
  } else {
    assertMayStart(sql, matterId)
    chainId = createChain(context)
    kv.put('boardAwaitingMaterials', chainId)
    sql.exec('UPDATE matter_state SET status_text=? WHERE matter_id=?', '正在查找相关材料…', matterId)
  }

  const generation = projectGeneration(sql, matterId)
  return { data: { chainId }, events: [eventPatch({ ...generation, topicBasis: topicBasis(sql.exec('SELECT * FROM matter_state WHERE matter_id=?',matterId).one()), status: String(sql.exec('SELECT status_text FROM matter_state WHERE matter_id=?', matterId).one().status_text) })] }
}
