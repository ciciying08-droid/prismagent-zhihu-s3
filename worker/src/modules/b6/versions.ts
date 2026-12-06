import type { Judgment } from '@prism/shared/domain/types'
import type { Env } from '../../env'
import { ApiError, type HttpStatus } from '../../lib/errors'
import { uuidv7 } from '../../lib/ids'
import type { SqlExecutor } from '../../store/schema'
import { eventPatch, executeIdempotent, requestDigest, type CommandContext, type CommandRequest } from '../b1/core/command'
import { appendWorkspaceEvent } from '../b1/core/events'
import { DRAFT_WEEK_MS } from '../b1/lifecycle/expiry'
import { enqueueJob } from '../b1/lifecycle/jobs'
import { archiveSnapshot, selectArchiveSource, storeArchive } from './archive'
import { grantsCurrent, judgmentSnapshot, referenceRevoked } from './judgment-snapshot'

type Frozen = ReturnType<typeof judgmentSnapshot> | ReturnType<typeof archiveSnapshot> | { type: 'decline' }
type FreezeRequest = { userId: string; envelope: CommandRequest; expiresAt: number | null }

function missing(): never { throw new ApiError(404, 'NOT_FOUND', '记录不存在。') }

/** One matter transaction checks provenance and fixes the source snapshot (including a new archive pin if needed). */
export async function historyFreeze(ctx: DurableObjectState, sql: SqlExecutor, body: FreezeRequest) {
  const { userId, envelope, expiresAt } = body, matterId = envelope.matterId!
  const digest = await requestDigest(envelope, { user: userId })
  return ctx.storage.transactionSync(() => {
    const now = Date.now()
    const state = sql.exec('SELECT is_saved FROM matter_state WHERE matter_id=? AND user_id=?', matterId, userId).toArray()[0]
    if (!state || expiresAt !== null && now >= expiresAt) missing()
    let source: ReturnType<typeof judgmentSnapshot> | undefined
    const result = executeIdempotent({ sql, userId, scopeId: matterId, now, request: envelope, digest, matterId, expiresAt }, context => {
      if (envelope.command.type === 'labArchive') return selectArchiveSource(context)
      if (envelope.command.type === 'decline') {
        return { data: {}, events: [eventPatch({ draft: state.is_saved === 0 })], userCommit: true }
      }
      if (envelope.command.type !== 'save') throw new ApiError(400, 'INVALID_ARGUMENT', '判断操作无效。')
      source = judgmentSnapshot(sql, matterId, envelope.command.judgment as Judgment)
      return { data: {} }
    })
    let frozen: Frozen
    if (envelope.command.type === 'labArchive') frozen = archiveSnapshot(sql, matterId, String(result.data.snapshotId))
    else if (envelope.command.type === 'decline') frozen = { type: 'decline' }
    else frozen = source ?? judgmentSnapshot(sql, matterId, envelope.command.judgment as Judgment)
    return { frozen, seq: result.data.seq }
  })
}

function saveVersion(context: CommandContext, source: ReturnType<typeof judgmentSnapshot>, wasSaved: boolean) {
  const { sql, userId, now } = context, matterId = context.scopeId
  const judgment = context.command.judgment as Judgment
  const record = sql.exec(`INSERT INTO judgment_record(judgment_id,user_id,matter_id,title,last_version_number,created_at,updated_at)
    VALUES(?,?,?,?,1,?,?) ON CONFLICT(matter_id) DO UPDATE SET last_version_number=last_version_number+1,
    title=excluded.title,updated_at=excluded.updated_at RETURNING judgment_id,last_version_number`,
    uuidv7(now), userId, matterId, source.topic, now, now).one()
  const versionId = uuidv7(now), judgmentId = String(record.judgment_id), versionNumber = Number(record.last_version_number)
  const { snapshot } = source
  sql.exec(`INSERT INTO judgment_version(version_id,judgment_id,user_id,matter_id,version_number,title,stance_text,
    confidence_level,next_step_text,next_step_confirmed_at,snapshot_schema_version,snapshot_json,saved_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,2,?,?)`, versionId, judgmentId, userId, matterId, versionNumber, source.topic, judgment.stance,
    source.confidence, snapshot.nextStep?.text ?? null, snapshot.nextStep ? now : null, JSON.stringify(snapshot), now)
  for (const node of source.associations) sql.exec('INSERT INTO version_node VALUES(?,?,?)', versionId, node.id, node.role)
  for (const evidence of snapshot.evidence) sql.exec('INSERT INTO version_evidence VALUES(?,?,?)', versionId, evidence.evidenceId, evidence.sourceId)
  for (const pin of snapshot.pins) sql.exec('INSERT INTO version_scenario VALUES(?,?)', versionId, pin.id)
  sql.exec('UPDATE matter SET is_saved=1,expires_at=NULL,title=?,updated_at=? WHERE matter_id=? AND user_id=?',
    source.topic, now, matterId, userId)
  const workspaceSeq = appendWorkspaceEvent(sql, userId, ['versions','matters'], now)
  if (!wasSaved) enqueueJob(sql, 'sync_save_state', userId, { matterId, isSaved: true, saveStateSeq: workspaceSeq }, now)
  return { data: { judgmentId, versionId, versionNumber, workspaceSeq } }
}

function visibleDirectory(sql: SqlExecutor, userId: string, matterId: string, now: number) {
  const row = sql.exec(`SELECT is_saved,expires_at FROM matter JOIN visitor USING(user_id)
    WHERE matter_id=? AND user_id=? AND deleted_at IS NULL AND deleting_at IS NULL AND (is_saved=1 OR expires_at>?)`,
    matterId, userId, now).toArray()[0]
  if (!row) missing()
  return row
}

function checkReceipt(sql: SqlExecutor, userId: string, data: Record<string, unknown>) {
  if (data.versionId && !sql.exec('SELECT 1 FROM judgment_version WHERE user_id=? AND version_id=?', userId, data.versionId).toArray().length) missing()
  if (data.archiveId && !sql.exec('SELECT 1 FROM experiment_archive WHERE user_id=? AND archive_id=?', userId, data.archiveId).toArray().length) missing()
  return data
}

export async function historyCommand(ctx: DurableObjectState, env: Env, sql: SqlExecutor, userId: string, envelope: CommandRequest) {
  const digest = await requestDigest(envelope, { user: userId })
  if (envelope.command.type === 'labUnarchive') {
    return ctx.storage.transactionSync(() => {
      const result = executeIdempotent({ sql, userId, scopeId: 'visitor', now: Date.now(), request: envelope, digest }, context => {
        const archiveId = String(context.command.id)
        if (!sql.exec('DELETE FROM experiment_archive WHERE user_id=? AND archive_id=? RETURNING archive_id', userId, archiveId).toArray().length) missing()
        sql.exec("DELETE FROM cross_store_job WHERE kind='mirror_archive_explanation' AND json_extract(payload_json,'$.archiveId')=?", archiveId)
        const workspaceSeq = appendWorkspaceEvent(sql, userId, ['experiments'], context.now)
        return { data: { id: archiveId, workspaceSeq } }
      })
      return result.data
    })
  }
  const matterId = envelope.matterId!
  const start = Date.now(), row = visibleDirectory(sql, userId, matterId, start)
  const options = { sql, userId, scopeId: matterId, request: envelope, digest }
  if (sql.exec(`SELECT 1 FROM idempotency_record WHERE user_id=? AND scope_id=? AND request_id=? AND expires_at>=?`,
    userId, matterId, envelope.requestId, start).toArray().length) {
    return ctx.storage.transactionSync(() => checkReceipt(sql, userId, executeIdempotent({ ...options, now: start }, missing).data))
  }
  const response = await env.MATTERS.getByName(matterId).fetch('https://matter/history-freeze', {
    method: 'POST', body: JSON.stringify({ userId, envelope, expiresAt: row.expires_at }),
  })
  if (!response.ok) {
    const body = await response.json() as { error: { code: string; message: string; details?: Record<string, unknown> } }
    throw new ApiError(response.status as HttpStatus, body.error.code, body.error.message, body.error.details)
  }
  const { data: { frozen, seq } } = await response.json() as { data: { frozen: Frozen; seq?: number } }
  // Arm before the transaction that creates the job: an eviction after commit and before the HTTP reply
  // must still deliver the save-state notification or pick up the existing A5 result.
  if (frozen.type === 'save' && !row.is_saved || frozen.type === 'labArchive' && frozen.status === 'pending') {
    const wake = Date.now() + 1000
    const current = await ctx.storage.getAlarm()
    if (current === null || wake < current) await ctx.storage.setAlarm(wake)
  }
  return ctx.storage.transactionSync(() => {
    const now = Date.now(), directory = visibleDirectory(sql, userId, matterId, now)
    const result = executeIdempotent({ ...options, now }, context => {
      if (frozen.type !== 'decline' && !grantsCurrent(sql, userId, matterId, frozen.grants)) throw referenceRevoked()
      const saved = directory.is_saved === 1
      if (frozen.type === 'save') return saveVersion(context, frozen, saved)
      if (!saved) sql.exec('UPDATE matter SET expires_at=MAX(expires_at,?),updated_at=? WHERE user_id=? AND matter_id=?',
        now + DRAFT_WEEK_MS, now, userId, matterId)
      if (frozen.type === 'labArchive') return storeArchive(context, frozen)
      const workspaceSeq = saved ? undefined : appendWorkspaceEvent(sql, userId, ['matters'], now)
      return { data: { draft: !saved, seq, workspaceSeq } }
    })
    return checkReceipt(sql, userId, result.data)
  })
}
