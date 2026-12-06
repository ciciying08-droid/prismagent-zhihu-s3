import type { A5 } from '@prism/shared'
import type { Pin } from '@prism/shared/domain/types'
import type { RunSpec } from '../../ai/attempt'
import { A5_INSTRUCTIONS, A5_VERSION } from '../../ai/prompts/a5'
import type { SqlExecutor } from '../../store/schema'
import { appendMatterEvent } from '../b1/core/events'
import { projectGeneration } from '../b1/core/projection'
import { readFrozenSnapshots } from './snapshots'
import { savedPins } from './scenario'

function changedReasons(pin: Pin, base?: Pin) {
  const previous = new Map(base?.review?.flatMap(p => p.reasons.map(r => [p.route.id + '/' + r.id, r.state] as const)))
  return pin.review?.flatMap(p => p.reasons.filter(r => base && previous.get(p.route.id + '/' + r.id) !== r.state)
    .map(r => ({ route: p.route.id, id: r.id, text: r.text, state: r.state }))) ?? []
}

export function explanationSpec(sql: SqlExecutor, matterId: string, snapshotId: string, runId: string, allowed: boolean): RunSpec {
  const pin = allowed ? readFrozenSnapshots(sql, matterId, snapshotId)[0]?.pin : undefined
  const base = pin?.base ? readFrozenSnapshots(sql, matterId, pin.base)[0]?.pin : undefined
  const conditions = pin?.conditions.map(c => c.id).filter(id => /^[A-Za-z0-9_-]{1,64}$/.test(id)) ?? []
  return { kind: 'A5', runId, snapshot: { matterId, snapshotId }, instructions: A5_INSTRUCTIONS, promptVersion: A5_VERSION,
    task: '解释这份已保存的情景。', blocks: [], ids: { conditions },
    manifest: { messages: [], profiles: [], references: [], materials: [], nodes: [], conditions },
    state: pin ? { plans: pin.review?.map(plan => ({ route: plan.route, reasons: plan.reasons, conditions: plan.conditions })),
      values: pin.controlValues ?? pin.values, variables: pin.variables, verified_conditions: pin.conditions.filter(c => c.verified !== null),
      changed_reasons: changedReasons(pin, base) } : {} }
}

export function finishExplanation(sql: SqlExecutor, matterId: string, snapshotId: string, taskId: string,
  spec: RunSpec, output: A5 | undefined, allowed: boolean) {
  const changes = allowed ? (spec.state as { changed_reasons?: { text: string }[] }).changed_reasons ?? [] : []
  const uncertainty = { basis: '保存时的条件和程序计算', cannot_judge: '尚未核实的前提及实际结果', how_to_verify: '逐项核对条件和实际安排。' }
  const fallback: A5 = { text: (changes.length ? '理由状态变化涉及' +
    changes.map(c => c.text.replace(/[。！？!?]/gu,' ')).join('、') + '。' : '') + '以上由程序按你确认的条件计算，不是预测；实际结果仍受后续条件和执行情况影响。', uncertainty, cited_ids: [], history_hint: false }
  const ready = allowed && !!output
  sql.exec(`UPDATE scenario_snapshot SET explanation_status=?,explanation_json=?,updated_at=?
    WHERE matter_id=? AND snapshot_id=? AND explanation_task_id=? AND explanation_status='pending'`,
    ready ? 'ready' : 'fallback', JSON.stringify(ready ? output : fallback), Date.now(), matterId, snapshotId, taskId)
  appendMatterEvent(sql, matterId, 'patch', { set: { pins: savedPins(sql, matterId), ...projectGeneration(sql, matterId) } })
}
