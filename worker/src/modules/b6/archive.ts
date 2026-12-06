import type { Pin } from '@prism/shared/domain/types'
import { canonicalJson } from '../../lib/json'
import { uuidv7 } from '../../lib/ids'
import { ApiError } from '../../lib/errors'
import type { SqlExecutor } from '../../store/schema'
import { eventPatch, type CommandContext } from '../b1/core/command'
import { appendWorkspaceEvent } from '../b1/core/events'
import { projectKnown } from '../b1/core/projection'
import { enqueueJob } from '../b1/lifecycle/jobs'
import { registerJobHandler } from '../b1/lifecycle/registry'
import { readFrozenSnapshots } from '../b5/snapshots'
import { freezeScenario, savedPins, type SourceGrant } from '../b5/scenario'
import { freezeProfiles } from '../b7/selection'
import { grantsCurrent, readGrants } from './judgment-snapshot'

function comparisonKey(pin: Pin) {
  const { id, time, name, explanation, base, ...inputs } = pin
  return canonicalJson(inputs)
}

export function selectArchiveSource(context: CommandContext) {
  const { sql, now } = context, matterId = context.matterId!, name = String(context.command.name).trim()
  if (!name || [...name].length > 100) throw new ApiError(400, 'INVALID_ARGUMENT', '存档名称需为 1–100 字。')
  const { pin } = freezeScenario(sql, matterId, name, now)
  const key = comparisonKey(pin)
  // Database order is (created_at,snapshot_id). Prefer the newest fully matching, still-authorized source.
  const match = readFrozenSnapshots(sql, matterId).reverse().find(row =>
    row.references.every(ref => ref.status === 'active') && comparisonKey(row.pin) === key)
  if (match) return { data: { snapshotId: match.pin.id }, userCommit: true }
  readGrants(sql, matterId, pin.refs)
  sql.exec(`INSERT INTO scenario_snapshot(snapshot_id,matter_id,kind,name,snapshot_schema_version,snapshot_json,
    explanation_status,created_at,updated_at) VALUES(?,?,'saved',?,1,?,'none',?,?)`,
    pin.id, matterId, name, JSON.stringify(pin), now, now)
  for (const ref of pin.refs) sql.exec('INSERT INTO snapshot_reference VALUES(?,?)', pin.id, ref)
  return { data: { snapshotId: pin.id }, userCommit: true, events: [eventPatch({ pins: savedPins(sql, matterId) })] }
}

export function archiveSnapshot(sql: SqlExecutor, matterId: string, snapshotId: string) {
  const source = readFrozenSnapshots(sql, matterId, snapshotId)[0]
  if (!source) throw new ApiError(404, 'NOT_FOUND', '找不到来源快照。')
  const matter = sql.exec('SELECT topic FROM matter_state WHERE matter_id=?', matterId).one()
  return { type: 'labArchive' as const, pin: source.pin, status: source.explanationStatus,
    grants: readGrants(sql, matterId, source.pin.refs), topic: String(matter.topic),
    known: projectKnown(sql, matterId), profiles: freezeProfiles(sql, matterId) }
}

export function storeArchive(context: CommandContext, source: ReturnType<typeof archiveSnapshot>) {
  const { sql, userId, now } = context, matterId = context.scopeId, archiveId = uuidv7(now)
  sql.exec(`INSERT INTO experiment_archive(archive_id,user_id,matter_id,source_snapshot_id,name,topic,snapshot_schema_version,
    scenario_snapshot_json,profile_snapshots_json,known_conditions_json,archived_at) VALUES(?,?,?,?,?,?,1,?,?,?,?)`,
    archiveId, userId, matterId, source.pin.id, String(context.command.name).trim(), source.topic,
    JSON.stringify(source.pin), JSON.stringify(source.profiles), JSON.stringify(source.known), now)
  if (source.status === 'pending') enqueueJob(sql, 'mirror_archive_explanation', userId,
    { archiveId, snapshotId: source.pin.id, matterId, grants: source.grants }, now)
  const workspaceSeq = appendWorkspaceEvent(sql, userId, ['experiments'], now)
  return { data: { archiveId, snapshotId: source.pin.id, workspaceSeq } }
}

export function archiveExplanation(sql: SqlExecutor, body: { userId: string; matterId: string; snapshotId: string }) {
  if (!sql.exec('SELECT 1 FROM matter_state WHERE matter_id=? AND user_id=?', body.matterId, body.userId).toArray().length) {
    throw new ApiError(404, 'NOT_FOUND', '找不到来源事项。')
  }
  const source = readFrozenSnapshots(sql, body.matterId, body.snapshotId)[0]
  if (!source || source.references.some(ref => ref.status !== 'active')) return { status: 'gone' }
  return { status: source.explanationStatus, explanation: source.pin.explanation }
}

// The visitor owns this job. It stores only identifiers, and reads the committed result from the original A5.
registerJobHandler('mirror_archive_explanation', async (job, context) => {
  const { sql, userId } = context, { archiveId } = job.payload
  const archive = sql.exec(`SELECT a.* FROM experiment_archive a JOIN visitor v USING(user_id)
    WHERE a.user_id=? AND a.archive_id=? AND v.deleting_at IS NULL`, userId, archiveId).toArray()[0]
  if (!archive) return
  const pin = JSON.parse(String(archive.scenario_snapshot_json))
  if (pin.explanation) return
  const matterId = String(archive.matter_id), snapshotId = String(archive.source_snapshot_id)
  let explanation: unknown, status: unknown
  if (job.payload.matterId === matterId && job.payload.snapshotId === snapshotId && Array.isArray(job.payload.grants)) {
    const grants = job.payload.grants as SourceGrant[]
    if (!grantsCurrent(sql, userId, matterId, grants)) return
    const response = await context.fetchMatter(matterId, '/archive-explanation', { method: 'POST',
      body: JSON.stringify({ userId, matterId, snapshotId }) })
    if (response.status === 404) return
    if (!response.ok) throw new Error('archive_source_unavailable')
    const result = await response.json() as { data: { status: string; explanation?: string } }
    if (!grantsCurrent(sql, userId, matterId, grants)) return
    if (result.data.status === 'pending') throw new Error('archive_source_pending')
    explanation = result.data.explanation
    status = result.data.status
  } else {
    // T04b queued a completed, inline explanation. Old records without any reference history may finish that delivery.
    const hasGrants = sql.exec("SELECT 1 FROM authorization_record WHERE matter_id=? AND user_id=? LIMIT 1", matterId, userId).toArray().length
    if (hasGrants || pin.refs?.length || pin.conditions?.some((item: { ref?: string }) => item.ref)) return
    explanation = job.payload.explanation
    status = job.payload.explanationStatus
  }
  if (typeof explanation !== 'string' || !['ready','fallback'].includes(String(status))) return
  // Recheck after the RPC. A removed archive or deleting visitor cannot receive a late write.
  const changed = sql.exec(`UPDATE experiment_archive SET scenario_snapshot_json=json_set(scenario_snapshot_json,
    '$.explanation',?,'$.explanationStatus',?) WHERE archive_id=? AND source_snapshot_id=? AND user_id=?
    AND json_extract(scenario_snapshot_json,'$.explanation') IS NULL
    AND EXISTS(SELECT 1 FROM visitor WHERE user_id=? AND deleting_at IS NULL) RETURNING archive_id`,
    explanation, status, archiveId, snapshotId, userId, userId).toArray()
  if (changed.length) appendWorkspaceEvent(sql, userId, ['experiments'])
})
