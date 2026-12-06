import { LabSnapshotError, V2LabMakePin, scenarioGuides } from '@prism/shared/domain'
import type { Pin, RuleMatter } from '@prism/shared/domain/types'
import { CALL_POLICY } from '../../ai/config'
import type { Env } from '../../env'
import type { VisitorDO } from '../../do/visitor'
import { ApiError } from '../../lib/errors'
import { uuidv7 } from '../../lib/ids'
import type { SqlExecutor } from '../../store/schema'
import { eventPatch, type CommandContext, type CommandResult } from '../b1/core/command'
import { projectMatter } from '../b1/core/projection'
import { readFrozenSnapshots } from './snapshots'
import { assertLabReady } from './values'

export interface SourceGrant {
  id: string
  version: string
  judgment: string
  reasons: boolean
  conditions: boolean
}

// Resolve only the rows represented in this pin. A route may have acquired unrelated reasons since it was frozen.
function sourceIds(sql: SqlExecutor, matterId: string, pin: Pin) {
  const routes = pin.routes ?? (pin.plans ?? pin.review ?? pin.results).map(plan => plan.route)
  const reasons = pin.reasonRules ?? (pin.plans ?? pin.review ?? []).flatMap(plan => plan.reasons.filter(r => r.source))
  const conditions = [...pin.conditions.map(c => c.id), ...(pin.reasonRules ?? []).flatMap(r => r.links.map(l => l.condition))]
  const rows = sql.exec(`SELECT r.reference_id FROM lab_reason r WHERE r.matter_id=? AND r.reason_id IN (SELECT value FROM json_each(?))
    UNION SELECT n.reference_id FROM lab_route r JOIN strata_node n ON n.route_id=r.route_id WHERE r.matter_id=? AND r.route_id IN (SELECT value FROM json_each(?))
    UNION SELECT c.reference_id FROM lab_condition c WHERE c.matter_id=? AND c.condition_id IN (SELECT value FROM json_each(?))`,
    matterId, JSON.stringify(reasons.map(r => r.id)), matterId, JSON.stringify(routes.map(r => r.id)), matterId, JSON.stringify(conditions)).toArray()
  return [...new Set([...(pin.refs ?? []), ...pin.conditions.flatMap(c => c.ref ? [c.ref] : []),
    ...rows.flatMap(row => typeof row.reference_id === 'string' ? [row.reference_id] : [])])]
}

function legacySourceIds(sql: SqlExecutor, matterId: string, snapshotId: string) {
  const row = sql.exec(`SELECT snapshot_json FROM scenario_snapshot WHERE matter_id=? AND snapshot_id=?
    AND json_type(snapshot_json,'$.reasonRules') IS NULL`, matterId, snapshotId).toArray()[0]
  return row ? sourceIds(sql, matterId, JSON.parse(String(row.snapshot_json)) as Pin) : []
}

export function frozenSourceIds(sql: SqlExecutor, matterId: string, snapshotId: string, knownLinks?: string[]) {
  const linked = knownLinks ?? sql.exec(`SELECT l.reference_id FROM snapshot_reference l JOIN scenario_snapshot s USING(snapshot_id)
    WHERE s.matter_id=? AND s.snapshot_id=?`, matterId, snapshotId).toArray().map(link => String(link.reference_id))
  return [...new Set([...linked, ...legacySourceIds(sql, matterId, snapshotId)])].sort()
}

export async function sourcesAllowed(sql: SqlExecutor, env: Env, matterId: string, userId: string, snapshotId: string) {
  const ids = frozenSourceIds(sql, matterId, snapshotId)
  return referencesAllowed(sql, env, matterId, userId, ids)
}

export async function referencesAllowed(sql: SqlExecutor, env: Env, matterId: string, userId: string, ids: readonly string[]) {
  if (!ids.length) return true
  const selected = JSON.stringify(ids)
  const links = sql.exec(`SELECT authorization_id,version_id,judgment_id,scope_json,status FROM history_reference
    WHERE matter_id=? AND reference_id IN (SELECT value FROM json_each(?))`, matterId, selected).toArray()
  if (links.length !== ids.length || links.some(link => link.status !== 'active')) return false
  const grants = links.map(row => {
    const scope = JSON.parse(String(row.scope_json))
    return { id: String(row.authorization_id), version: String(row.version_id), judgment: String(row.judgment_id),
      reasons: !!scope.reasons?.length, conditions: !!scope.conditions?.length }
  })
  const owner = (env.VISITORS as DurableObjectNamespace<VisitorDO>).getByName(userId)
  const authorized = await owner.explorationAllowed(matterId, grants)
  return authorized && Number(sql.exec(`SELECT COUNT(*) AS n FROM history_reference WHERE matter_id=?
    AND status='active' AND reference_id IN (SELECT value FROM json_each(?))`, matterId, selected).one().n) === ids.length
}

export function savedPins(sql: SqlExecutor, matterId: string) {
  return readFrozenSnapshots(sql, matterId).map(item => item.pin)
}

export function freezeScenario(sql: SqlExecutor, matterId: string, name: string, now: number, base?: string) {
  assertLabReady(sql, matterId)
  const matter = projectMatter(sql, matterId, 0, 'active') as unknown as RuleMatter
  if (matter.labV2) matter.labV2.retiredOptions = Object.fromEntries(sql.exec(
    'SELECT condition_id,value_a,value_b FROM lab_condition WHERE matter_id=? AND in_lab=0', matterId).toArray()
    .map(row => [row.condition_id, [row.value_a,row.value_b]]))
  let pin
  try { pin = V2LabMakePin(matter, scenarioGuides[matter.scenario], name, base) }
  catch (error) {
    if (!(error instanceof LabSnapshotError)) throw error
    throw new ApiError(error.reason === 'not_found' ? 404 : 422, error.reason === 'not_found' ? 'NOT_FOUND' : 'RULE_VIOLATION',
      error.message, { reason: error.reason })
  }
  const inherited = base ? legacySourceIds(sql, matterId, base) : []
  pin.refs = [...new Set([...sourceIds(sql, matterId, pin), ...inherited])].sort()
  pin.time = now
  return { pin, matter }
}

export function saveScenario(context: CommandContext, baseAllowed: boolean): CommandResult {
  const { sql, now, userId, requestId, command } = context, matterId = context.matterId!
  const name = String(command.name).trim(), base = command.base as string | undefined
  if (base && !sql.exec('SELECT 1 FROM scenario_snapshot WHERE matter_id=? AND snapshot_id=?', matterId, base).toArray().length) {
    throw new ApiError(404, 'NOT_FOUND', '找不到这个快照。')
  }
  if (!baseAllowed) throw new ApiError(422, 'RULE_VIOLATION', '快照的来源授权已撤销。', { reason: 'reference_revoked' })
  const { pin, matter } = freezeScenario(sql, matterId, name, now, base)
  const taskId = uuidv7(now)
  sql.exec(`INSERT INTO gen_task(task_id,user_id,matter_id,call_kind,purpose,target_id,trigger_request_id,status,max_attempts,
    deadline_at,created_at,updated_at) VALUES(?,?,?,'A5','scenario_explain',?,?,'pending',?,?,?,?)`,
    taskId, userId, matterId, pin.id, requestId, CALL_POLICY.A5.maxAttempts, now + CALL_POLICY.A5.timeoutMs, now, now)
  sql.exec(`INSERT INTO scenario_snapshot(snapshot_id,matter_id,kind,name,base_snapshot_id,snapshot_schema_version,snapshot_json,
    explanation_status,explanation_task_id,created_at,updated_at) VALUES(?,?,'saved',?,?,1,?,'pending',?,?,?)`,
    pin.id, matterId, name, base ?? null, JSON.stringify(pin), taskId, now, now)
  for (const ref of pin.refs) sql.exec('INSERT INTO snapshot_reference VALUES(?,?)', pin.id, ref)
  // V2LabMakePin appended the new pin to the projected list. Keep the same order as a subsequent SSE read.
  matter.pins.sort((a, b) => (a.time ?? 0) - (b.time ?? 0) || a.id.localeCompare(b.id))
  return { data: { taskId }, userCommit: true, events: [eventPatch({ pins: matter.pins, generating: true })] }
}
