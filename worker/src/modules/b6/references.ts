import type { Note } from '@prism/shared/domain/types'
import type { Env } from '../../env'
import type { VisitorDO } from '../../do/visitor'
import { ApiError } from '../../lib/errors'
import { uuidv7 } from '../../lib/ids'
import type { SqlExecutor } from '../../store/schema'
import { eventNode, eventPatch, executeIdempotent, type CommandContext, type CommandRequest } from '../b1/core/command'
import { projectClues } from '../b1/core/projection'
import { enqueueJob } from '../b1/lifecycle/jobs'
import { useReference } from '../b5/reference-conditions'
import { readActiveReferences } from '../b5/snapshots'

export type ReferenceAction = { type: 'reference' | 'useReference' | 'revoke'; id: string; referenceId?: string }
type Grant = {
  id: string
  version: string
  judgment: string
  label: string
  scope: { reasons: Note[]; conditions: Note[] }
}
type Decision = { grant?: Grant; revoked?: true; error?: 'missing' | 'conflict' }
const missing = () => new ApiError(404, 'NOT_FOUND', '找不到可用的历史引用。')
const conflict = () => new ApiError(409, 'IDEMPOTENCY_CONFLICT', '同一 requestId 的请求内容不同。')

export function scopeNotes(value: unknown): Note[] {
  return Array.isArray(value)
    ? value.flatMap((note) =>
        note && typeof note.id === 'string' && typeof note.text === 'string' ? [{ id: note.id, text: note.text }] : [],
      )
    : []
}

/** Visitor-side grant and its content-free receipt commit together. A lost response cannot create another grant. */
export function mutateReferenceGrant(
  ctx: DurableObjectState,
  sql: SqlExecutor,
  owner: string,
  userId: string,
  matterId: string,
  requestId: string,
  digest: string,
  action: ReferenceAction,
): Decision {
  if (owner !== userId) return { error: 'missing' }
  return ctx.storage.transactionSync((): Decision => {
    const now = Date.now()
    const visible = sql
      .exec(
        `SELECT 1 FROM matter m JOIN visitor v USING(user_id) WHERE m.matter_id=? AND m.user_id=?
      AND v.deleting_at IS NULL AND m.deleted_at IS NULL AND (m.is_saved=1 OR m.expires_at>?)`,
        matterId,
        userId,
        now,
      )
      .toArray()[0]
    if (!visible) return { error: 'missing' }
    const receipt = sql
      .exec(
        'SELECT request_digest,result_json FROM idempotency_record WHERE user_id=? AND scope_id=? AND request_id=? AND expires_at>=?',
        userId,
        matterId,
        requestId,
        now,
      )
      .toArray()[0]
    if (receipt && receipt.request_digest !== digest) return { error: 'conflict' }
    const previousId = receipt && JSON.parse(String(receipt.result_json)).authorizationId
    const field = action.type === 'reference' && !previousId ? 'version_id' : 'authorization_id'
    const existing = sql
      .exec(
        `SELECT * FROM authorization_record WHERE user_id=? AND matter_id=? AND purpose='exploration_context'
      AND ${field}=? AND status='authorized' ORDER BY authorized_at,authorization_id LIMIT 1`,
        userId,
        matterId,
        previousId || action.id,
      )
      .toArray()[0]
    const remember = (id: string) => {
      if (!receipt)
        sql.exec(
          `INSERT OR REPLACE INTO idempotency_record
        (user_id,scope_id,request_id,command_type,request_digest,status,result_json,http_status,created_at,expires_at)
        VALUES(?,?,?,?,?,'completed',?,200,?,?)`,
          userId,
          matterId,
          requestId,
          action.type,
          digest,
          JSON.stringify({ authorizationId: id }),
          now,
          now + 86_400_000,
        )
    }
    if (action.type === 'revoke') {
      if (previousId) return { revoked: true }
      if (!existing) return { error: 'missing' }
      sql.exec("UPDATE authorization_record SET status='revoked',revoked_at=? WHERE authorization_id=?", now, action.id)
      enqueueJob(sql, 'revoke_reference', userId, { matterId, referenceId: action.referenceId }, now)
      remember(action.id)
      return { revoked: true }
    }
    if ((previousId || action.type === 'useReference') && !existing) return { error: 'missing' }
    const versionId = action.type === 'reference' ? action.id : String(existing!.version_id)
    const version = sql
      .exec(
        `SELECT j.* FROM judgment_version j JOIN matter m ON m.matter_id=j.matter_id AND j.user_id=m.user_id
      WHERE j.user_id=? AND j.version_id=? AND m.deleted_at IS NULL`,
        userId,
        versionId,
      )
      .toArray()[0]
    if (!version || (existing && existing.judgment_id !== version.judgment_id)) return { error: 'missing' }
    const id = existing ? String(existing.authorization_id) : uuidv7(now)
    const permissions = existing ? JSON.parse(String(existing.scope_json)) : { reasons: true, conditions: true }
    if (!existing)
      sql.exec(
        `INSERT INTO authorization_record(authorization_id,user_id,purpose,judgment_id,version_id,matter_id,scope_json,status,authorized_at,created_at)
      VALUES(?,?,'exploration_context',?,?,?,?,'authorized',?,?)`,
        id,
        userId,
        version.judgment_id,
        versionId,
        matterId,
        JSON.stringify(permissions),
        now,
        now,
      )
    if (action.type === 'reference') remember(id)
    const snapshot = JSON.parse(String(version.snapshot_json))
    const label =
      '来自时间机器 · ' +
      new Date(Number(version.saved_at)).toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' }) +
      ' · V' +
      version.version_number
    return {
      grant: {
        id,
        judgment: String(version.judgment_id),
        version: versionId,
        label,
        scope: {
          reasons: permissions.reasons === true ? scopeNotes(snapshot.reasons) : [],
          conditions: permissions.conditions === true ? scopeNotes(snapshot.conditions) : [],
        },
      },
    }
  })
}

function installReference(context: CommandContext, grant: Grant) {
  const { sql, now, matterId } = context
  const prior = sql
    .exec(
      'SELECT reference_id,status FROM history_reference WHERE matter_id=? AND authorization_id=?',
      matterId,
      grant.id,
    )
    .toArray()[0]
  if (prior && prior.status !== 'active') throw missing()
  if (prior) return { data: { id: prior.reference_id } }
  sql.exec(
    `INSERT INTO history_reference(reference_id,matter_id,judgment_id,version_id,authorization_id,label,scope_json,status,referenced_at)
    VALUES(?,?,?,?,?,?,?,'active',?)`,
    grant.id,
    matterId,
    grant.judgment,
    grant.version,
    grant.id,
    grant.label,
    JSON.stringify(grant.scope),
    now,
  )
  sql.exec(
    `INSERT INTO strata_node(node_id,matter_id,layer,kind,depth,origin,text,quote,status,reference_id,created_at,updated_at)
    VALUES(?,?,'claim','cause','surface','reference',?,?,'accepted',?,?,?)`,
    grant.id,
    matterId,
    grant.label,
    grant.scope.reasons.map((note) => note.text).join('；'),
    grant.id,
    now,
    now,
  )
  return {
    data: { id: grant.id },
    userCommit: true,
    events: [
      eventNode(projectClues(sql, matterId!, grant.id)[0]),
      eventPatch({ references: readActiveReferences(sql, matterId!) }),
    ],
  }
}

function importCondition(ctx: DurableObjectState, context: CommandContext, grant: Grant) {
  const { sql, command, now, matterId } = context
  const ref = sql
    .exec(
      "SELECT reference_id,scope_json FROM history_reference WHERE reference_id=? AND authorization_id=? AND matter_id=? AND status='active'",
      command.id,
      grant.id,
      matterId,
    )
    .toArray()[0]
  const allowed = grant.scope.conditions.find((note) => note.id === command.condition)
  if (
    !ref ||
    !allowed ||
    !scopeNotes(JSON.parse(String(ref.scope_json)).conditions).some(
      (note) => note.id === allowed.id && note.text === allowed.text,
    )
  )
    throw missing()
  return useReference(context, ctx.storage.kv)
}

export async function handleReferenceCommand(
  ctx: DurableObjectState,
  env: Env,
  sql: SqlExecutor,
  userId: string,
  matterId: string,
  envelope: CommandRequest,
  digest: string,
  expiresAt: number | null,
  clean: (id: string) => Promise<void>,
) {
  const command = envelope.command
  const type = command.type as ReferenceAction['type']
  const checkMatter = () => {
    if (
      (expiresAt !== null && Date.now() >= expiresAt) ||
      !sql.exec('SELECT 1 FROM matter_state WHERE matter_id=? AND user_id=?', matterId, userId).toArray()[0]
    )
      throw missing()
  }
  checkMatter()
  const prior = sql
    .exec(
      'SELECT request_digest,result_json FROM idempotency_record WHERE user_id=? AND scope_id=? AND request_id=? AND expires_at>=?',
      userId,
      matterId,
      envelope.requestId,
      Date.now(),
    )
    .toArray()[0]
  if (prior) {
    if (prior.request_digest !== digest) throw conflict()
    // Only stable IDs and cursors are stored. A replay never reinstalls an earlier grant.
    return JSON.parse(String(prior.result_json))
  }
  const refId = String(command.id ?? '')
  const local =
    type !== 'reference' &&
    sql
      .exec('SELECT authorization_id FROM history_reference WHERE matter_id=? AND reference_id=?', matterId, refId)
      .toArray()[0]
  if (type !== 'reference' && !local) throw missing()
  const action: ReferenceAction = {
    type,
    id: local ? String(local.authorization_id) : String(command.version),
    referenceId: refId,
  }
  const visitor = (env.VISITORS as DurableObjectNamespace<VisitorDO>).getByName(userId)
  const decision = await visitor.referenceGrant(userId, matterId, envelope.requestId, digest, action)
  if (decision.error === 'conflict') throw conflict()
  if (decision.error) throw missing()
  if (type === 'revoke') await clean(refId)
  if (type === 'reference' && decision.grant) {
    // A new grant can overtake delivery of the previous grant's revocation job.
    const old = sql
      .exec(
        "SELECT reference_id,authorization_id FROM history_reference WHERE matter_id=? AND version_id=? AND authorization_id<>? AND status='active'",
        matterId,
        decision.grant.version,
        decision.grant.id,
      )
      .toArray()[0]
    if (old) {
      const check = await visitor.referenceGrant(userId, matterId, uuidv7(), digest, {
        type: 'useReference',
        id: String(old.authorization_id),
      })
      // If the row we found is a new active grant, the grant in this delayed response is the stale one.
      if (check.grant || ctx.storage.kv.get('revoked-history:' + decision.grant.id)) throw missing()
      await clean(String(old.reference_id))
    }
  }
  return ctx.storage.transactionSync(() => {
    checkMatter()
    return executeIdempotent(
      { sql, userId, scopeId: matterId, now: Date.now(), request: envelope, digest, matterId, expiresAt },
      (context) => {
        if (type === 'revoke') return { data: { id: refId, referenceId: refId }, userCommit: true }
        const grant = decision.grant
        if (
          !grant ||
          ctx.storage.kv.get('revoked-history:' + grant.id) ||
          ctx.storage.kv.get('revoked-history:' + grant.version)
        )
          throw missing()
        return type === 'reference' ? installReference(context, grant) : importCondition(ctx, context, grant)
      },
    ).data
  })
}
