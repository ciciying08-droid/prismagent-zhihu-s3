import { mirrorClaimTitle } from '../modules/b2/edit-claim'
import { CleanupQueue, destructiveCommand, type CleanupIntent, type CleanupReply, type CleanupStamp } from '../modules/b1/lifecycle/recovery-queue'
import { approvedBoardGrants } from '../modules/b3/board-sources'
import { revokeBoardGrant } from '../modules/b3/board-reference'
import { deliverReferenceRevocation, flushReferenceRevocations } from '../modules/b1/lifecycle/revoke-reference'
import { grantsCurrent } from '../modules/b6/judgment-snapshot'
import { comparisonSourcesAllowed, explainChanges, nextComparisonWake, purgeComparisons, recoverComparisons } from '../modules/b6/comparison'
import { mutateReferenceGrant, type ReferenceAction } from '../modules/b6/references'
import { historyCommand } from '../modules/b6/versions'
import { isPersonalCommand, runPersonalCommand } from '../modules/b7/profiles'
import { selectProfiles } from '../modules/b7/selection'
import { DurableObject } from 'cloudflare:workers'
import type { SourceGrant } from '../modules/b5/scenario'
import type { MetricsDO } from './metrics'
import { liveInputBound } from '../ai/config'
import type { ComparisonGrant } from '../ai/attempt'
import { canonicalJson, sha256Hex } from '../lib/json'
import { inspectTarget, platformProof, restoreTarget, type RestoreStage } from '../ops/preview-pitr'
import { previewPitrEnabled, recoveryEnabled, openRecoveryEpoch, recoveryUnavailable } from '../ops/recovery-access'
import { localRecoveryProof, type RecoveryInventory } from '../ops/local-recovery'
import { ApiError, apiErrorFrom } from '../lib/errors'
import type { Env } from '../env'
import { ensureSchema, type SqlExecutor } from '../store/schema'
import { appendWorkspaceEvent, workspaceSse, workspaceSnapshot } from '../modules/b1/core/events'
import { canExportMatter, exportVisitor } from '../modules/b1/lifecycle/export'
import { assertDraftDeletable, reconcileExpiredDraft, retireExpiredDraft, revokeDraftComparisons } from '../modules/b1/lifecycle/expiry'
import { dueJobs, enqueueJob, finishJob, nextJobAt, retryJob } from '../modules/b1/lifecycle/jobs'
import { jobHandlerFor } from '../modules/b1/lifecycle/registry'
import { assertCommandFields, cleanupIdempotency, executeIdempotent, parseCommandRequest, requestDigest } from '../modules/b1/core/command'
import { uuidv7, uuidv7Time } from '../lib/ids'
import { activeTesterGrant, testerGrantKey, testerRegistry, type PreviewInvite } from '../ops/test-invites'

import { admitModel, discardRestoredCredential, modelStatus, readModelForMatter, removeVisitorModel, saveModelSettings } from '../modules/model-access/settings'

const WEEK = 7 * 24 * 60 * 60 * 1000

function ok(data: unknown, traceId: string): Response {
  return Response.json({ ok: true, data, traceId }, { headers: { 'cache-control': 'no-store' } })
}
function failure(error: unknown, traceId: string): Response {
  const api = apiErrorFrom(error)
  return Response.json({ ok: false, error: { code: api.code, message: api.message, ...(api.details ? { details: api.details } : {}) }, traceId },
    { status: api.status, headers: { 'cache-control': 'no-store' } })
}


export class VisitorDO extends DurableObject<Env> {
  private ready = false
  private activeRequests = 0

  async inspectPreviewPoint(userId: string, lock: string) {
    if (!previewPitrEnabled(this.env)) return 'unknown'
    return this.ctx.blockConcurrencyWhile(async () => {
      const target = await this.metrics().previewTarget(userId, lock, this.ctx.id.toString())
      return target ? inspectTarget(this.ctx, target) : 'unknown'
    })
  }

  async restorePreviewPoint(userId: string, lock: string, stage: RestoreStage) {
    if (!previewPitrEnabled(this.env) || (stage !== 'early' && stage !== 'clean')) return false
    return restoreTarget(this.ctx, stage, () => this.metrics().previewTarget(userId, lock, this.ctx.id.toString(), stage))
  }

  async localRecoveryInventory(lockId: string, capture: boolean): Promise<RecoveryInventory | null> {
    const userId = this.userId()
    if (!recoveryEnabled(this.env) || !await this.metrics().localRecoveryPhase(userId, lockId, capture) || this.activeRequests) return null
    const sql = this.ctx.storage.sql
    const owner = sql.exec('SELECT 1 FROM visitor WHERE user_id=? AND deleting_at IS NULL', userId).toArray()[0]
    const pending = sql.exec(`SELECT 1 FROM cross_store_job WHERE status<>'done'
      UNION ALL SELECT 1 FROM gen_task WHERE status IN ('pending','running','uncertain')
      UNION ALL SELECT 1 FROM gen_run WHERE runtime_purged_at IS NULL
      UNION ALL SELECT 1 FROM idempotency_record WHERE status='processing' LIMIT 1`).toArray()[0]
    if (!owner || pending || this.cleanup.hasWork()) return null
    const matterIds = sql.exec('SELECT matter_id FROM matter WHERE user_id=? AND deleted_at IS NULL ORDER BY matter_id', userId).toArray()
      .map(row => String(row.matter_id))
    const proof = await (previewPitrEnabled(this.env) ? this.ctx.blockConcurrencyWhile(() => platformProof(this.ctx, lockId, capture)) :
      localRecoveryProof(this.ctx.storage, this.ctx.id.toString(), lockId, capture))
    return proof && { proof, matterIds }
  }
  async personalModelForMatter(id:string) {
    await this.admit()
    const sql=this.sql()
    this.assertVisitor(sql)
    const owner=this.userId()
    if (!sql.exec('SELECT 1 FROM matter WHERE user_id=? AND matter_id=? AND deleted_at IS NULL AND (is_saved=1 OR expires_at>?)',owner,id,Date.now()).toArray()[0])
      throw new Error('model_matter_unavailable')
    return readModelForMatter(this.ctx.storage.kv,this.env,owner,id)
  }

  private metrics() { return (this.env.METRICS as DurableObjectNamespace<MetricsDO>).getByName('global', { locationHint: 'apac' }) }
  private cleanup = new CleanupQueue(this.ctx.storage, this.userId(), () => this.metrics(), (intent, stamp) => this.applyCleanup(intent, stamp),
    () => this.runDueJobs(Date.now()), async () => {
      await this.ctx.storage.deleteAll()
      await this.ctx.storage.deleteAlarm()
      this.ready = false
    })

  private async admit() {
    const userId = this.userId()
    let state = await this.metrics().visitorRecoveryState(userId)
    if (state.status === 'unknown' && !this.ctx.storage.kv.get('recovery-admitted')) {
      // Upgrade a previously issued identity using its existing live directory. This does not verify a restore baseline.
      const sql = this.sql()
      if (sql.exec('SELECT 1 FROM deleted_visitor WHERE user_id=?', userId).toArray()[0]) {
        throw new ApiError(401, 'UNAUTHENTICATED', '会话已失效。')
      }
      const live = sql.exec('SELECT 1 FROM visitor WHERE user_id=? AND deleting_at IS NULL', userId).toArray()[0]
      if (live && !this.ctx.storage.kv.get('recovery-admitted')) {
        await this.metrics().initVisitorBoundary(userId, Date.now())
        state = await this.metrics().visitorRecoveryState(userId)
      }
    }
    if (state.status === 'deleted') throw new ApiError(401, 'UNAUTHENTICATED', '会话已失效。')
    if (state.status !== 'open') throw recoveryUnavailable()
    if (!this.ctx.storage.kv.get('recovery-admitted')) this.ctx.storage.kv.put('recovery-admitted', true)
    if (state.epoch > 0) discardRestoredCredential(this.ctx.storage.kv, state.epoch)
    return state.epoch
  }

  private async submitCleanup(intent: CleanupIntent, traceId: string) {
    const reply = await this.cleanup.submit(intent)
    return Response.json({ ...reply.body, traceId }, { status: reply.status, headers: { 'cache-control': 'no-store' } })
  }

  private async applyCleanup(intent: CleanupIntent, stamp: CleanupStamp): Promise<CleanupReply> {
    const traceId = crypto.randomUUID()
    try {
      const userId = this.userId()
      let response: Response
      if (intent.channel === 'expiry') {
        const matterId = intent.target!
        const now = Date.now()
        const result = await this.checkExpiry(matterId, now)
        if (result.uncertain) throw new Error('expiry_unavailable')
        if (result.needsCleanup) {
          const retired = this.ctx.storage.transactionSync(() => retireExpiredDraft(this.sql(), userId, matterId, now, result.expiresAt))
          if (!retired) throw new Error('expiry_changed')
          return { status: 200, body: { ok: true, data: { visible: false, expiresAt: null } } }
        }
        return { status: 200, body: { ok: true, data: { ...result } } }
      }
      if (intent.channel === 'matter') {
        const matterId = intent.target!
        const row = this.sql().exec(`SELECT expires_at FROM matter JOIN visitor USING(user_id) WHERE user_id=? AND matter_id=?
          AND deleted_at IS NULL AND deleting_at IS NULL AND (is_saved=1 OR expires_at>?)`, userId, matterId, Date.now()).toArray()[0]
        if (!row) throw new ApiError(404, 'NOT_FOUND', '事项不存在。')
        response = await this.env.MATTERS.getByName(matterId).fetch('https://matter/command', { method: 'POST',
          body: JSON.stringify({ ...intent.envelope, userId, matterId, expiresAt: row.expires_at, cleanup: stamp }) })
      } else response = await this.dispatch(intent.envelope, traceId)
      const { traceId: _trace, ...body } = await response.json() as CleanupReply['body'] & { traceId: string }
      return { status: response.status, body }
    } catch (error) {
      if (!(error instanceof ApiError) || error.status >= 500) throw error
      const { traceId: _trace, ...body } = await failure(error, traceId).json() as CleanupReply['body'] & { traceId: string }
      return { status: error.status, body }
    }
  }

  private sql(): SqlExecutor {
    if (!this.ready) {
      ensureSchema(this.ctx.storage.sql, Date.now(), (work) => this.ctx.storage.transactionSync(work))
      this.ready = true
      // Older workers acknowledged version-targeted jobs without forwarding them. Re-delivery is idempotent.
      if (!this.ctx.storage.kv.get('versionRevocationsRequeued')) {
        const count = this.ctx.storage.transactionSync(() => {
          const repaired = this.ctx.storage.sql.exec(`UPDATE cross_store_job SET status='pending',next_attempt_at=?
            WHERE kind='revoke_reference' AND status='done' AND json_type(payload_json,'$.versionId')='text'
              AND COALESCE(json_extract(payload_json,'$.referenceId'),'')=''`, Date.now()).rowsWritten
          this.ctx.storage.kv.put('versionRevocationsRequeued', true)
          return repaired
        })
        if (count > 0) this.ctx.waitUntil(this.scheduleAlarm())
      }
    }
    return this.ctx.storage.sql
  }

  async fetch(request: Request): Promise<Response> {
    const traceId = request.headers.get('x-trace-id') ?? crypto.randomUUID()
    this.activeRequests++
    try {
      const url = new URL(request.url)
      if (url.pathname === '/session') return await this.session(request, traceId)
      const epoch = await this.admit()
      if (url.pathname === '/cleanup-matter') {
        const body = await request.json() as Record<string, unknown>
        const envelope = parseCommandRequest({ command: body.command, matterId: body.matterId, requestId: body.requestId, expectedRevision: body.expectedRevision })
        if (!destructiveCommand(envelope.command)) throw new ApiError(400, 'INVALID_ARGUMENT', '清理命令无效。')
        return await this.submitCleanup({ channel: 'matter', target: envelope.matterId, envelope }, traceId)
      }
      if (url.pathname === '/test-invite' && request.method === 'POST' && this.env.PREVIEW_TEST_INVITES === '1') {
        const grant = await request.json() as PreviewInvite
        const result = await testerRegistry(this.env, grant.id).claimPreviewTester(this.userId(), grant.expiresAt)
        if (result === 'full') throw new ApiError(409, 'REVISION_CONFLICT', '12 个组内测试名额已领完，请用已领取的浏览器进入。')
        if (result !== 'ok') throw new ApiError(403, 'FORBIDDEN', '这条测试邀请已结束。')
        this.assertVisitor(this.sql())
        this.ctx.storage.kv.put(testerGrantKey, grant)
        return ok({ expiresAt: grant.expiresAt }, traceId)
      }
      if (url.pathname === '/model-settings') {
        const assertOwner=()=>this.assertVisitor(this.sql())
        assertOwner()
        const grant = await activeTesterGrant(this.ctx.storage.kv, this.env, this.userId())
        assertOwner()
        const status = request.method === 'GET' ? modelStatus(this.ctx.storage.kv)
          : await saveModelSettings(this.ctx.storage, this.env, this.userId(), epoch, await request.json(), assertOwner)
        return ok(grant ? { ...status, testerUntil: grant.expiresAt } : status, traceId)
      }
      if (url.pathname === '/workspace') return await this.workspace(traceId)
      if (url.pathname === '/events') return this.events(request, epoch)
      if (url.pathname === '/revoke-board-grant' && request.method === 'POST') {
        const { matterId, authorizationId } = await request.json() as { matterId: string; authorizationId: string }
        this.ctx.storage.transactionSync(() => revokeBoardGrant(this.sql(), this.userId(), matterId, authorizationId, Date.now()))
        return ok({ revoked: true }, traceId)
      }
      if (url.pathname === '/mirror-topic' && request.method === 'POST') {
        const { matterId, topic, revision } = await request.json() as { matterId: string; topic: string; revision: number }
        const sql = this.sql()
        this.assertVisitor(sql)
        const visible = await this.checkExpiry(matterId, Date.now())
        if (visible.uncertain) throw new ApiError(500, 'INTERNAL_ERROR', '事项期限待核对。')
        if (!visible.visible) throw new ApiError(404, 'NOT_FOUND', '事项不存在。')
        this.assertVisitor(sql)
        this.ctx.storage.transactionSync(() => mirrorClaimTitle(sql, this.ctx.storage.kv, this.userId(), matterId, topic, revision, Date.now()))
        return ok({}, traceId)
      }
      if (url.pathname === '/authorize') return await this.authorize(request, traceId)
      if (url.pathname === '/explanations') {
        const sql = this.sql()
        this.assertVisitor(sql)
        return ok(await explainChanges(this.ctx, this.env, sql, this.userId(), url.searchParams.get('versionId') ?? '', await request.json()), traceId)
      }
      if (url.pathname === '/commands') return await this.command(request, traceId)
      if (url.pathname === '/export') return await this.export(traceId)
      return failure(new ApiError(404, 'NOT_FOUND', '找不到访客接口。'), traceId)
    } catch (error) {
      return failure(error, traceId)
    } finally {
      this.activeRequests--
    }
  }

  private async session(request: Request, traceId: string): Promise<Response> {
    const body = await request.json() as Record<string, unknown>
    const userId = String(body.userId ?? '')
    if (!userId || userId !== this.userId()) throw new ApiError(400, 'INVALID_ARGUMENT', '访客编号无效。')
    if (body.newIdentity !== true) await this.admit()
    const sql = this.sql()
    if (body.newIdentity === true && userId === this.userId() &&
      !sql.exec('SELECT 1 FROM visitor UNION ALL SELECT 1 FROM deleted_visitor LIMIT 1').toArray()[0]) {
      await this.metrics().initVisitorBoundary(userId, Date.now())
    }
    if (body.newIdentity === true) await this.admit()
    const now = Date.now()
    let created = false
    this.ctx.storage.transactionSync(() => {
      const row = sql.exec('SELECT user_id, deleting_at FROM visitor WHERE user_id = ?', userId).toArray()[0]
      if (row?.deleting_at || sql.exec('SELECT 1 FROM deleted_visitor WHERE user_id=?', userId).toArray().length) throw new ApiError(401, 'UNAUTHENTICATED', '会话已失效。')
      if (row) {
        sql.exec('UPDATE visitor SET last_seen_at = ?, updated_at = ? WHERE user_id = ?', now, now, userId)
      } else {
        if (body.newIdentity !== true) throw new ApiError(401, 'UNAUTHENTICATED', '会话已失效。')
        sql.exec('INSERT INTO visitor (user_id, created_at, updated_at, last_seen_at) VALUES (?, ?, ?, ?)', userId, now, now, now)
        sql.exec('INSERT OR IGNORE INTO event_scope (scope_id, seq_high) VALUES (?, 0)', userId)
        created = true
      }
    })
    return ok({ userId, created }, traceId)
  }

  private async workspace(traceId: string): Promise<Response> {
    const sql = this.sql()
    this.assertVisitor(sql)
    await this.reconcileDueDrafts(Date.now(), true)
    this.assertVisitor(sql)
    return ok(workspaceSnapshot(sql, this.userId()), traceId)
  }

  private events(request: Request, epoch: number): Response {
    this.assertVisitor(this.sql())
    const url = new URL(request.url)
    const raw = url.searchParams.get('since') ?? request.headers.get('last-event-id')
    const since = raw === null || raw === '' ? undefined : Number(raw)
    if (since !== undefined && (!Number.isSafeInteger(since) || since < 0)) throw new ApiError(400, 'INVALID_ARGUMENT', 'since 必须是非负整数。')
    return workspaceSse(this.sql(), this.userId(), since, { signal: request.signal,
      allowed: async () => await openRecoveryEpoch(this.env, this.userId()) === epoch })
  }

  private async export(traceId: string): Promise<Response> {
    const sql = this.sql()
    this.assertVisitor(sql)
    await this.reconcileDueDrafts(Date.now(), true)
    await flushReferenceRevocations(this.env, sql)
    this.assertVisitor(sql)
    const userId = this.userId()
    const revision = () => sql.exec('SELECT seq_high FROM event_scope WHERE scope_id=?', userId).one().seq_high
    const before = revision()
    const mattersRows = sql.exec('SELECT matter_id FROM matter WHERE user_id = ? AND deleted_at IS NULL ORDER BY created_at, matter_id', userId).toArray()
    const matters: Record<string, unknown>[] = []
    for (const directory of mattersRows) {
      const matterId = String(directory.matter_id)
      const response = await this.env.MATTERS.get(this.env.MATTERS.idFromName(matterId)).fetch(new Request('https://matter/export'))
      const body = response.ok ? await response.json() as { data?: { data?: Record<string, unknown> } } : null
      if (!body?.data?.data) {
        throw new ApiError(500, 'INTERNAL_ERROR', '暂时无法完整导出数据，请重试。')
      }
      matters.push(body.data.data)
    }
    this.assertVisitor(sql)
    // Each matter was read across an RPC. Recheck visibility before releasing the assembled download.
    if (before !== revision() || matters.some(data => !canExportMatter(sql, userId, data))) {
      throw new ApiError(500, 'INTERNAL_ERROR', '导出期间记录已变化，请重新导出。')
    }
    return ok(exportVisitor(sql, userId, matters), traceId)
  }

  async boardGrants(matterId: string, grants: SourceGrant[]) {
    if (await openRecoveryEpoch(this.env, this.userId()) === null) return []
    return approvedBoardGrants(grants, grant => this.currentGrants(matterId, [grant]))
  }

  recoveryAdmission() { return this.admit() }

  async initializationAllowed(matterId: string) {
    await this.admit()
    return Boolean(this.sql().exec(`SELECT 1 FROM matter JOIN visitor USING(user_id)
      WHERE matter_id=? AND user_id=? AND deleted_at IS NULL AND deleting_at IS NULL AND (is_saved=1 OR expires_at>?)`,
    matterId, this.userId(), Date.now()).toArray()[0])
  }

  async referenceGrant(userId: string, matterId: string, requestId: string, digest: string, action: ReferenceAction) {
    this.activeRequests++
    try {
      await this.admit()
      const result = mutateReferenceGrant(this.ctx, this.sql(), this.userId(), userId, matterId, requestId, digest, action)
      if (result.revoked) await this.scheduleAlarm()
      return result
    } finally {
      this.activeRequests--
    }
  }

  async explorationAllowed(matterId: string, grants: SourceGrant[]): Promise<boolean> {
    return await openRecoveryEpoch(this.env, this.userId()) !== null && this.currentGrants(matterId, grants)
  }

  private currentGrants(matterId: string, grants: SourceGrant[]) {
    return grantsCurrent(this.sql(), this.userId(), matterId, grants)
  }

  /** Internal Pi send gate. The durable run selects the authorization, including its current scope. */
  async comparisonAllowed(runId: string, digest: string, grant: ComparisonGrant): Promise<boolean> {
    if (grant.userId !== this.userId() || await openRecoveryEpoch(this.env, grant.userId) === null) return false
    const now = Date.now()
    const row = this.sql().exec(`SELECT a.scope_json FROM gen_run r
      JOIN gen_task t ON t.task_id=r.task_id AND t.call_kind='A6' AND t.purpose='change_explain'
      JOIN authorization_record a ON a.authorization_id=t.target_id AND a.user_id=t.user_id
      JOIN visitor v ON v.user_id=t.user_id AND v.deleting_at IS NULL
      JOIN judgment_version source ON source.version_id=a.version_id AND source.judgment_id=a.judgment_id AND source.user_id=a.user_id
      JOIN matter m ON m.matter_id=source.matter_id AND m.user_id=v.user_id AND m.deleted_at IS NULL
      WHERE r.run_id=? AND r.status='running' AND t.status='running' AND r.attempt=t.attempt_count
      AND t.deadline_at>? AND t.input_digest=? AND t.user_id=? AND a.purpose='judgment_comparison'
      AND a.status='authorized' AND a.version_id=? AND a.target_kind=? AND a.target_id=?
      AND ((a.target_kind='version' AND EXISTS (SELECT 1 FROM judgment_version j JOIN matter dest USING(matter_id)
        WHERE j.version_id=a.target_id AND j.user_id=v.user_id AND dest.user_id=v.user_id AND dest.deleted_at IS NULL))
        OR (a.target_kind='matter' AND EXISTS (SELECT 1 FROM matter dest WHERE dest.matter_id=a.target_id
          AND dest.user_id=v.user_id AND dest.deleted_at IS NULL AND (dest.is_saved=1 OR dest.expires_at>?))))`,
      runId, now, digest, grant.userId, grant.versionId, grant.targetKind, grant.targetId, now).toArray()[0]
    if (!row || !(grant.scope.reasons || grant.scope.conditions)) return false
    if (canonicalJson(JSON.parse(String(row.scope_json))) !== canonicalJson(grant.scope)) return false
    return grant.targetKind !== 'matter' || comparisonSourcesAllowed(this.ctx, runId, grant.targetId,
      grants => this.currentGrants(grant.targetId, grants))
  }

  private async lastMatterCommit(sql: SqlExecutor, matterId: string) {
    const response = await this.env.MATTERS.getByName(matterId).fetch(new Request('https://matter/commit'))
    if (response.status === 404 && sql.exec(`SELECT 1 FROM idempotency_record WHERE user_id=? AND scope_id='visitor'
      AND command_type='start' AND status='processing' AND json_extract(result_json,'$.created')=? LIMIT 1`,
      this.userId(), matterId).toArray().length) return null
    if (!response.ok) return undefined
    const body = await response.json() as { data: { lastUserCommitAt: number | null } }
    return body.data.lastUserCommitAt
  }

  private async authorize(request: Request, traceId: string): Promise<Response> {
    const sql = this.sql()
    this.assertVisitor(sql)
    const body = await request.json() as Record<string, unknown>
    const matterId = String(body.matterId ?? '')
    await flushReferenceRevocations(this.env, sql, matterId)
    this.assertVisitor(sql)
    const row = sql.exec('SELECT * FROM matter WHERE matter_id = ? AND deleted_at IS NULL', matterId).toArray()[0]
    if (!row) throw new ApiError(404, 'NOT_FOUND', '事项不存在。')
    if (String(row.user_id) !== this.userId()) throw new ApiError(404, 'NOT_FOUND', '事项不存在。')
    if (Number(row.is_saved) === 0 && row.expires_at !== null && Number(row.expires_at) <= Date.now()) {
      const reconciled = await this.reconcileDraft(matterId, Date.now())
      if (!reconciled.visible) {
        await this.scheduleAlarm()
        throw new ApiError(404, 'NOT_FOUND', '事项不存在。')
      }
      return ok({ matterId, expiresAt: reconciled.expiresAt, isSaved: reconciled.expiresAt === null }, traceId)
    }
    return ok({ matterId, expiresAt: row.expires_at === null ? null : Number(row.expires_at), isSaved: Number(row.is_saved) === 1 }, traceId)
  }

  private async command(request: Request, traceId: string): Promise<Response> {
    const sql = this.sql()
    const body = await request.json() as Record<string, unknown>
    const envelope = parseCommandRequest(body)
    if (destructiveCommand(envelope.command)) {
      if (envelope.command.type === 'profileClear') {
        const prior = sql.exec("SELECT request_digest FROM idempotency_record WHERE scope_id='visitor' AND request_id=? AND expires_at>=?",
          envelope.requestId, Date.now()).toArray()[0]
        if (prior && prior.request_digest !== await requestDigest(envelope, { user: this.userId() })) throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', '同一 requestId 的请求内容不同。')
        if (!prior) this.assertVisitor(sql)
      } else this.assertVisitor(sql)
      return this.submitCleanup({ channel: 'visitor', envelope }, traceId)
    }
    return this.dispatch(envelope, traceId)
  }

  private async dispatch(envelope: ReturnType<typeof parseCommandRequest>, traceId: string): Promise<Response> {
    const sql = this.sql()
    // profileClear 自己先查幂等回执：进入 deleting 后同一 requestId 仍应拿到原 200，
    // 不能被 assertVisitor 提前改成 401；未删除时下面的事务仍会校验访客状态。
    if (envelope.command.type !== 'profileClear') this.assertVisitor(sql)
    const userId = this.userId()
    const now = Date.now()
    if (['save', 'decline', 'labArchive', 'labUnarchive'].includes(envelope.command.type)) {
      const data = await historyCommand(this.ctx, this.env, sql, userId, envelope)
      await this.scheduleAlarm()
      return ok(data, traceId)
    }
    if (isPersonalCommand(envelope.command.type)) return ok(await runPersonalCommand(sql, this.env, this.ctx.storage, userId, envelope), traceId)
    if (envelope.command.type === 'start') return this.start(envelope, userId, now, traceId)
    if (envelope.command.type === 'openDraft') return this.openDraft(envelope, userId, now, traceId)
    if (envelope.command.type === 'deleteDraft') return this.deleteDraft(envelope, userId, now, traceId)
    if (envelope.command.type === 'deleteVersion') return this.deleteVersion(envelope, userId, now, traceId)
    if (envelope.command.type === 'deleteSeries') return this.deleteSeries(envelope, userId, now, traceId)
    if (envelope.command.type === 'profileClear') return this.profileClear(envelope, userId, now, traceId)
    throw new ApiError(400, 'INVALID_ARGUMENT', '这条命令尚未实现。', { reason: 'unknown_command' })
  }

  private async start(envelope: ReturnType<typeof parseCommandRequest>, userId: string, now: number, traceId: string): Promise<Response> {
    const sql = this.sql()
    const command = envelope.command
    assertCommandFields(command, ['type', 'topic', 'scenario', 'entry', 'selectedProfileIds', 'sampleId'])
    const topic = typeof command.topic === 'string' ? command.topic.trim() : ''
    const scenario = command.scenario === 'research' || command.scenario === 'career' ? command.scenario : 'career'
    const entry = command.entry === 'lab' ? 'lab' : 'explore'
    if (!topic || topic.length > 500) throw new ApiError(400, 'INVALID_ARGUMENT', '题目长度必须在 1–500 字之间。', { field: 'topic' })
    const digest = await requestDigest(envelope, { user: userId })
    cleanupIdempotency(sql, now)
    const lookup = () => sql.exec("SELECT * FROM idempotency_record WHERE user_id=? AND scope_id='visitor' AND request_id=?",
      userId, envelope.requestId).toArray()[0]
    let record = lookup()
    if (!record) {
      let modelMode: 'live' | 'replay' = 'live'
      if (command.sampleId) {
        const metrics = (this.env.METRICS as DurableObjectNamespace<MetricsDO>).getByName('global', { locationHint: 'apac' })
        modelMode = this.env.MODEL_MODE !== 'fake' && !liveInputBound('deepseek-flash', 'tool')
          ? 'replay' : await metrics.sampleCreationMode().catch(() => 'replay' as const)
      }
      const tester = await activeTesterGrant(this.ctx.storage.kv, this.env, userId)
      record = this.ctx.storage.transactionSync(() => {
        this.assertVisitor(sql)
        const raced = lookup()
        if (raced) return raced
        const created = uuidv7(now), expiresAt = now + WEEK
        if ((this.env.MODEL_MODE==='live' || this.env.MODEL_CREDENTIAL_KEY) && admitModel(this.ctx.storage.kv, created, tester)) modelMode='live'
        const profileRevisions = selectProfiles(sql, userId, topic, command.selectedProfileIds)
          .map(({ id, revision }) => ({ id, revision }))
        sql.exec(`INSERT INTO idempotency_record
          (user_id,scope_id,request_id,command_type,request_digest,status,result_json,created_at,expires_at)
          VALUES (?,'visitor',?,'start',?,'processing',?,?,?)`, userId, envelope.requestId, digest,
          JSON.stringify({ created, modelMode, expiresAt, profileRevisions }), now, now + 24 * 60 * 60 * 1000)
        sql.exec(`INSERT INTO matter (matter_id,user_id,title,scenario,entry,is_saved,expires_at,created_at,updated_at)
          VALUES (?,?,?,?,?,0,?,?,?)`, created, userId, topic, scenario, entry, expiresAt, now, now)
        return lookup()
      })
    }
    if (record.request_digest !== digest) throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', '同一 requestId 的请求内容不同。')
    // A pre-upgrade processing receipt has no recoverable object ID.
    if (!record.result_json) throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', '同一 requestId 的请求仍在处理中。')
    const intent = JSON.parse(String(record.result_json))
    const matterId = intent.created
    const visible = () => {
      this.assertVisitor(sql)
      const row = sql.exec('SELECT expires_at FROM matter WHERE matter_id=? AND user_id=? AND deleted_at IS NULL', matterId, userId).toArray()[0]
      if (!row || (row.expires_at !== null && Number(row.expires_at) <= Date.now())) throw new ApiError(404, 'NOT_FOUND', '事项不存在。')
    }
    visible()
    if (record.status === 'completed') return ok(intent, traceId)
    await this.scheduleAlarm() // Also expire a creation whose initialize RPC never arrived.
    const refs = intent.profileRevisions as { id: string; revision: number }[]
    const profiles = refs.flatMap(({ id, revision }) => sql.exec(`SELECT r.profile_id AS id,r.revision_number AS revision,r.category,r.slot,r.text,
        r.source_matter_id AS sourceMatterId,r.source_message_id AS sourceMessageId
        FROM profile_revision r JOIN profile p USING(profile_id)
        WHERE p.user_id=? AND r.profile_id=? AND r.revision_number=?`, userId, id, revision).toArray())
    if (profiles.length !== refs.length) {
      // An already initialized matter owns its independent snapshots, even after profile deletion.
      const probe = await this.env.MATTERS.getByName(matterId).fetch(new Request('https://matter/commit'))
      if (probe.status === 404) throw new ApiError(404, 'NOT_FOUND', '档案不存在。')
      if (!probe.ok) throw new ApiError(500, 'INTERNAL_ERROR', '事项初始化状态待核对。')
    }
    const { modelMode, expiresAt } = intent
    // An interrupted RPC leaves this content-free intent in place. Re-delivery uses the same DO, mode and task.
    const initialized = await this.env.MATTERS.getByName(matterId).fetch(new Request('https://matter/initialize', {
      method: 'POST', body: JSON.stringify({ matterId, userId, topic, scenario, entry, modelMode, profiles, expiresAt, requestId: envelope.requestId }),
    }))
    if (!initialized.ok) throw new ApiError(500, 'INTERNAL_ERROR', '事项初始化失败。')
    const { data } = await initialized.json() as { data: { seq: number; taskId: string } }
    const result = this.ctx.storage.transactionSync(() => {
      visible()
      const current = lookup()
      if (current?.status === 'completed') return JSON.parse(String(current.result_json))
      const workspaceSeq = appendWorkspaceEvent(sql, userId, ['matters'], now)
      const payload = { created: matterId, seq: data.seq, expiresAt, workspaceSeq, taskId: data.taskId }
      sql.exec(`UPDATE idempotency_record SET status='completed',http_status=200,result_json=?
        WHERE user_id=? AND scope_id='visitor' AND request_id=?`, JSON.stringify(payload), userId, envelope.requestId)
      return payload
    })
    await this.scheduleAlarm()
    return ok(result, traceId)
  }

  private async openDraft(envelope: ReturnType<typeof parseCommandRequest>, userId: string, now: number, traceId: string): Promise<Response> {
    const sql = this.sql()
    assertCommandFields(envelope.command, ['type', 'id'])
    const id = typeof envelope.command.id === 'string' ? envelope.command.id : ''
    // 04 §4.1：先复核可见性，再查有效回执；已删草稿的重放不能拿到旧 200。
    const visible = sql.exec('SELECT * FROM matter WHERE matter_id = ? AND deleted_at IS NULL', id).toArray()[0]
    if (!visible || String(visible.user_id) !== userId) throw new ApiError(404, 'NOT_FOUND', '事项不存在。')
    if (Number(visible.is_saved) === 1) throw new ApiError(422, 'RULE_VIOLATION', '事项已保存。', { reason: 'matter_saved' })
    if (visible.expires_at !== null && Number(visible.expires_at) <= now) throw new ApiError(404, 'NOT_FOUND', '事项不存在。')
    const digest = await requestDigest(envelope, { user: userId })
    cleanupIdempotency(sql, now)
    const outcome = this.ctx.storage.transactionSync(() => executeIdempotent({
      sql, userId, scopeId: 'visitor', now, request: envelope, digest, matterId: id, expiresAt: null,
    }, (context) => {
      const row = sql.exec('SELECT * FROM matter WHERE matter_id = ? AND deleted_at IS NULL', id).toArray()[0]
      if (!row || String(row.user_id) !== userId) throw new ApiError(404, 'NOT_FOUND', '事项不存在。')
      if (Number(row.is_saved) === 1) throw new ApiError(422, 'RULE_VIOLATION', '事项已保存。', { reason: 'matter_saved' })
      if (row.expires_at !== null && Number(row.expires_at) <= context.now) throw new ApiError(404, 'NOT_FOUND', '事项不存在。')
      const requestedAt = uuidv7Time(envelope.requestId)
      if (requestedAt !== null && context.now - requestedAt > 24 * 60 * 60 * 1000) {
        throw new ApiError(400, 'INVALID_ARGUMENT', '打开请求已过期。', { reason: 'request_expired' })
      }
      const expiresAt = context.now + WEEK
      sql.exec('UPDATE matter SET expires_at = ?, updated_at = ? WHERE matter_id = ?', expiresAt, context.now, id)
      const workspaceSeq = appendWorkspaceEvent(sql, userId, ['matters'], context.now)
      return { data: { id, expiresAt, workspaceSeq } }
    }))
    await this.scheduleAlarm()
    return ok(outcome.data, traceId)
  }

  private async deleteDraft(envelope: ReturnType<typeof parseCommandRequest>, userId: string, now: number, traceId: string): Promise<Response> {
    const sql = this.sql()
    assertCommandFields(envelope.command, ['type', 'id'])
    const id = typeof envelope.command.id === 'string' ? envelope.command.id : ''
    const digest = await requestDigest(envelope, { user: userId })
    cleanupIdempotency(sql, now)
    const outcome = this.ctx.storage.transactionSync(() => executeIdempotent({
      sql, userId, scopeId: 'visitor', now, request: envelope, digest, matterId: id, expiresAt: null,
    }, (context) => {
      const row = sql.exec('SELECT * FROM matter WHERE matter_id = ? AND deleted_at IS NULL', id).toArray()[0]
      assertDraftDeletable(row, userId)
      sql.exec('UPDATE matter SET deleted_at = ?, updated_at = ? WHERE matter_id = ? AND deleted_at IS NULL', context.now, context.now, id)
      revokeDraftComparisons(sql, userId, id, context.now)
      sql.exec('DELETE FROM authorization_record WHERE user_id = ? AND matter_id = ?', userId, id)
      enqueueJob(sql, 'purge_matter', userId, { matterId: id }, context.now)
      const workspaceSeq = appendWorkspaceEvent(sql, userId, ['matters'], context.now)
      return { data: { id, deleted: true, workspaceSeq } }
    }))
    if (!outcome.replayed) {
      await recoverComparisons(this.ctx, this.env, sql, userId)
      await this.env.MATTERS.get(this.env.MATTERS.idFromName(id)).fetch(new Request('https://matter/gone', { method: 'POST' })).catch(() => undefined)
      await this.scheduleAlarm()
    }
    return ok(outcome.data, traceId)
  }

  private deleteVersion(envelope: ReturnType<typeof parseCommandRequest>, userId: string, now: number, traceId: string): Promise<Response> {
    return this.deleteVersionCommand(envelope, userId, now, traceId, 'version')
  }

  private deleteSeries(envelope: ReturnType<typeof parseCommandRequest>, userId: string, now: number, traceId: string): Promise<Response> {
    return this.deleteVersionCommand(envelope, userId, now, traceId, 'series')
  }

  private async deleteVersionCommand(
    envelope: ReturnType<typeof parseCommandRequest>, userId: string, now: number, traceId: string, mode: 'version' | 'series',
  ): Promise<Response> {
    const sql = this.sql()
    assertCommandFields(envelope.command, ['type', 'id'])
    const id = typeof envelope.command.id === 'string' ? envelope.command.id : ''
    const digest = await requestDigest(envelope, { user: userId })
    cleanupIdempotency(sql, now)
    const outcome = this.ctx.storage.transactionSync(() => executeIdempotent({
      sql, userId, scopeId: 'visitor', now, request: envelope, digest, expiresAt: null,
    }, (context) => {
      let matterId = id
      let judgmentId = ''
      let versionIds: string[] = []
      if (mode === 'version') {
        const version = sql.exec('SELECT version_id, judgment_id, matter_id FROM judgment_version WHERE version_id = ? AND user_id = ?', id, userId).toArray()[0]
        if (!version) throw new ApiError(404, 'NOT_FOUND', '判断版本不存在。')
        matterId = String(version.matter_id)
        judgmentId = String(version.judgment_id)
        versionIds = [String(version.version_id)]
      } else {
        const matter = sql.exec('SELECT matter_id FROM matter WHERE matter_id = ? AND user_id = ? AND deleted_at IS NULL', id, userId).toArray()[0]
        if (!matter) throw new ApiError(404, 'NOT_FOUND', '事项不存在。')
        const rows = sql.exec('SELECT version_id, judgment_id FROM judgment_version WHERE matter_id = ? AND user_id = ?', id, userId).toArray()
        versionIds = rows.map((row) => String(row.version_id))
        judgmentId = rows[0] ? String(rows[0].judgment_id) : ''
      }
      if (versionIds.length === 0) throw new ApiError(404, 'NOT_FOUND', '判断版本不存在。')

      for (const versionId of versionIds) {
        const referencingMatters = sql.exec(`SELECT DISTINCT matter_id FROM (
          SELECT matter_id FROM authorization_record
          WHERE user_id = ? AND version_id = ? AND purpose = 'exploration_context' AND matter_id IS NOT NULL
          UNION
          SELECT target_id AS matter_id FROM authorization_record
          WHERE user_id = ? AND version_id = ? AND purpose = 'judgment_comparison'
            AND target_kind = 'matter' AND target_id IS NOT NULL
        ) WHERE matter_id IS NOT NULL`, userId, versionId, userId, versionId).toArray()
        sql.exec('DELETE FROM reflection WHERE version_id = ? AND user_id = ?', versionId, userId)
        sql.exec(`UPDATE authorization_record SET status='revoked',revoked_at=? WHERE user_id=? AND status='authorized'
          AND (version_id=? OR (purpose='judgment_comparison' AND target_kind='version' AND target_id=?))`,
          context.now, userId, versionId, versionId)
        sql.exec('DELETE FROM judgment_version WHERE version_id = ? AND user_id = ?', versionId, userId)
        for (const row of referencingMatters) {
          enqueueJob(sql, 'revoke_reference', userId, { matterId: String(row.matter_id), versionId }, context.now)
        }
      }
      const remaining = judgmentId
        ? sql.exec('SELECT COUNT(*) AS count FROM judgment_version WHERE judgment_id = ?', judgmentId).one()
        : { count: 0 }
      const last = Number(remaining.count ?? 0) === 0
      const changed = last ? ['versions', 'reflections', 'matters'] : ['versions', 'reflections']
      const workspaceSeq = appendWorkspaceEvent(sql, userId, changed, context.now)
      if (last) {
        if (judgmentId) sql.exec('DELETE FROM judgment_record WHERE judgment_id = ? AND user_id = ?', judgmentId, userId)
        sql.exec('UPDATE matter SET is_saved = 0, expires_at = ?, updated_at = ? WHERE matter_id = ? AND user_id = ?',
          context.now + WEEK, context.now, matterId, userId)
        enqueueJob(sql, 'sync_save_state', userId, { matterId, isSaved: false, saveStateSeq: workspaceSeq }, context.now)
      }
      return {
        data: {
          id, matterId, versionsDeleted: versionIds.length, isSaved: !last, workspaceSeq,
        },
      }
    }))
    if (!outcome.replayed) await this.scheduleAlarm()
    await flushReferenceRevocations(this.env, sql)
    await recoverComparisons(this.ctx, this.env, sql, userId)
    return ok(outcome.data, traceId)
  }

  private async profileClear(envelope: ReturnType<typeof parseCommandRequest>, userId: string, now: number, traceId: string): Promise<Response> {
    const sql = this.sql()
    assertCommandFields(envelope.command, ['type'])
    const digest = await requestDigest(envelope, { user: userId })
    cleanupIdempotency(sql, now)
    const existing = sql.exec('SELECT * FROM idempotency_record WHERE user_id = ? AND scope_id = ? AND request_id = ?',
      userId, 'visitor', envelope.requestId).toArray()[0]
    if (existing) {
      if (existing.request_digest !== digest) throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', '同一 requestId 的请求内容不同。')
      if (existing.status === 'completed') return ok(JSON.parse(String(existing.result_json ?? '{}')), traceId)
      throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', '同一 requestId 的请求仍在处理中。')
    }
    const result = this.ctx.storage.transactionSync(() => {
      const visitor = sql.exec('SELECT deleting_at FROM visitor WHERE user_id = ?', userId).toArray()[0]
      if (!visitor) throw new ApiError(401, 'UNAUTHENTICATED', '会话已失效。')
      if (visitor.deleting_at) throw new ApiError(422, 'RULE_VIOLATION', '正在删除你的数据。', { reason: 'deleting' })
      sql.exec('UPDATE visitor SET deleting_at = ?, updated_at = ? WHERE user_id = ?', now, now, userId)
      enqueueJob(sql, 'purge_visitor', userId, { userId }, now)
      const payload = { cleared: true, deleting: true }
      sql.exec(`INSERT INTO idempotency_record
        (user_id, scope_id, request_id, command_type, request_digest, status, http_status, result_json, created_at, expires_at)
        VALUES (?, 'visitor', ?, 'profileClear', ?, 'completed', 200, ?, ?, ?)`,
      userId, envelope.requestId, digest, JSON.stringify(payload), now, now + 24 * 60 * 60 * 1000)
      return payload
    })
    await this.scheduleAlarm()
    return ok(result, traceId)
  }

  private async purgeVisitor(userId: string): Promise<void> {
    const sql = this.sql()
    await purgeComparisons(this.env, sql, userId, this.ctx)
    const matters = sql.exec('SELECT matter_id FROM matter WHERE user_id = ?', userId).toArray()
    for (const row of matters) {
      const matterId = String(row.matter_id)
      const response = await this.env.MATTERS.get(this.env.MATTERS.idFromName(matterId)).fetch(new Request('https://matter/purge', { method: 'POST' }))
      // 任一事項清理失败时保留访客级数据并重试，不能先把目录删掉留下正文孤儿。
      if (!response.ok && response.status !== 404) throw new Error(`purge_visitor matter failed: ${response.status}`)
    }
    this.ctx.storage.transactionSync(() => {
      sql.exec('DELETE FROM reflection WHERE user_id = ?', userId)
      sql.exec('DELETE FROM judgment_version WHERE user_id = ?', userId)
      sql.exec('DELETE FROM judgment_record WHERE user_id = ?', userId)
      sql.exec('DELETE FROM authorization_record WHERE user_id = ?', userId)
      sql.exec('DELETE FROM experiment_archive WHERE user_id = ?', userId)
      sql.exec('DELETE FROM profile_revision WHERE profile_id IN (SELECT profile_id FROM profile WHERE user_id = ?)', userId)
      sql.exec('DELETE FROM profile WHERE user_id = ?', userId)
      sql.exec('DELETE FROM matter WHERE user_id = ?', userId)
      sql.exec('DELETE FROM event_log WHERE scope_id = ?', userId)
      sql.exec('DELETE FROM event_scope WHERE scope_id = ?', userId)
      sql.exec('DELETE FROM idempotency_record WHERE user_id = ?', userId)
      sql.exec('DELETE FROM cross_store_job WHERE target_scope_id = ?', userId)
      sql.exec('INSERT OR REPLACE INTO deleted_visitor (user_id, deleted_at) VALUES (?, ?)', userId, Date.now())
      removeVisitorModel(this.ctx.storage.kv)
      sql.exec('DELETE FROM visitor WHERE user_id = ?', userId)
    })
  }

  private async scheduleAlarm(): Promise<void> {
    const sql = this.sql()
    const now = Date.now()
    const row = sql.exec("SELECT MIN(expires_at) AS at FROM matter WHERE is_saved = 0 AND deleted_at IS NULL AND expires_at IS NOT NULL").toArray()[0]
    const candidates: number[] = []
    if (this.cleanup.hasWork()) candidates.push(now + 10_000)
    const comparisonAt = nextComparisonWake(sql)
    if (comparisonAt !== null) candidates.push(comparisonAt)
    if (row && row.at !== null && row.at !== undefined) {
      const expiry = Number(row.at)
      // 已到期但回查结果不明时不要以 now+1 自旋；退避一分钟再重试。
      candidates.push(expiry <= now ? now + 60_000 : expiry)
    }
    const jobAt = nextJobAt(sql)
    if (jobAt !== null) candidates.push(jobAt <= now ? now + 10_000 : jobAt)
    if (candidates.length === 0) return
    const desired = Math.max(now + 1000, Math.min(...candidates))
    const current = await this.ctx.storage.getAlarm()
    if (current === null || desired < current) await this.ctx.storage.setAlarm(desired)
  }

  private async reconcileDraft(matterId: string, now: number) {
    const observed = await this.checkExpiry(matterId, now)
    if (!observed.needsCleanup) return observed
    const requestId = (await sha256Hex('expiry:' + matterId + ':' + observed.expiresAt)).slice(0, 32)
    const reply = await this.cleanup.submit({ channel: 'expiry', target: matterId, envelope: { requestId, command: { type: 'expireDraft' } } })
    return reply.body.data as unknown as typeof observed
  }

  private checkExpiry(matterId: string, now: number) {
    return reconcileExpiredDraft(this.sql(), this.userId(), matterId, now, () => this.lastMatterCommit(this.sql(), matterId))
  }

  private async reconcileDueDrafts(now: number, reading: boolean) {
    const expired = this.sql().exec(`SELECT matter_id FROM matter
      WHERE is_saved=0 AND deleted_at IS NULL AND expires_at <= ?`, now).toArray()
    for (const row of expired) {
      const matterId = String(row.matter_id)
      const result = await this.reconcileDraft(matterId, now)
      if (result.uncertain && reading) throw new ApiError(500, 'INTERNAL_ERROR', '暂时无法核实草稿状态，请重试。')
      if (!result.visible && !result.uncertain) {
        await this.env.MATTERS.getByName(matterId).fetch('https://matter/gone', { method: 'POST' }).catch(() => undefined)
      }
    }
    if (reading && expired.length) await this.scheduleAlarm()
  }

  async alarm(): Promise<void> {
    this.activeRequests++
    try { await this.runAlarm() } finally { this.activeRequests-- }
  }

  private async runAlarm() {
    const now = Date.now()
    const gate = await this.metrics().visitorRecoveryState(this.userId())
    if (gate.status !== 'open') {
      if (gate.status === 'deleted' && this.cleanup.hasWork()) await this.cleanup.resume()
      else if (gate.status !== 'deleted') await this.ctx.storage.setAlarm(now + 60_000)
      return
    }
    const sql = this.sql()
    try {
      await this.reconcileDueDrafts(now, false)
      await recoverComparisons(this.ctx, this.env, sql, this.userId())
      await this.runDueJobs(now)
      await this.cleanup.resume()
    } finally {
      const state = await this.metrics().visitorRecoveryState(this.userId())
      if (state.status !== 'deleted' || this.cleanup.hasWork()) await this.scheduleAlarm()
    }
  }

  private runningJobs?: Promise<void>

  private runDueJobs(now: number) {
    this.runningJobs ??= this.drainDueJobs(now).finally(() => { this.runningJobs = undefined })
    return this.runningJobs
  }

  private async drainDueJobs(now: number) {
    const sql = this.sql()
    for (const job of dueJobs(sql, now, 10)) {
      try {
        const external = jobHandlerFor(job.kind)
        if (external) {
          await external(job, {
            userId: this.userId(), sql, now,
            fetchMatter: (matterId, path, init) => this.env.MATTERS.get(this.env.MATTERS.idFromName(matterId))
              .fetch(new Request(`https://matter${path}`, init)),
          })
          finishJob(sql, job.jobId, now)
        } else if (job.kind === 'purge_matter') {
          const matterId = typeof job.payload.matterId === 'string' ? job.payload.matterId : ''
          if (matterId) {
            const response = await this.env.MATTERS.get(this.env.MATTERS.idFromName(matterId)).fetch(new Request('https://matter/purge', { method: 'POST' }))
            if (!response.ok && response.status !== 404) throw new Error(`purge_matter failed: ${response.status}`)
            this.ctx.storage.transactionSync(() => {
              sql.exec('DELETE FROM authorization_record WHERE user_id = ? AND matter_id = ?', this.userId(), matterId)
              sql.exec(`UPDATE idempotency_record SET status='completed',http_status=404,result_json=json_object('created',?)
                WHERE user_id=? AND command_type='start' AND status='processing' AND json_extract(result_json,'$.created')=?`,
                matterId, this.userId(), matterId)
              this.ctx.storage.kv.delete('model-access:personal:'+matterId)
              sql.exec('DELETE FROM matter WHERE matter_id = ? AND user_id = ?', matterId, this.userId())
              this.ctx.storage.kv.delete('topic-revision:' + matterId)
            })
          }
          finishJob(sql, job.jobId, now)
        } else if (job.kind === 'purge_visitor') {
          await this.purgeVisitor(this.userId())
          return
        } else if (job.kind === 'sync_save_state') {
          const matterId = typeof job.payload.matterId === 'string' ? job.payload.matterId : ''
          if (matterId) {
            const response = await this.env.MATTERS.get(this.env.MATTERS.idFromName(matterId)).fetch(new Request('https://matter/save-state', {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ isSaved: job.payload.isSaved === true, saveStateSeq: Number(job.payload.saveStateSeq ?? 0) }),
            }))
            // 事项已删除：迟到回写终止，不能重建正文。
            if (response.status !== 404 && !response.ok) throw new Error(`sync_save_state failed: ${response.status}`)
          }
          finishJob(sql, job.jobId, now)
        } else if (job.kind === 'mirror_matter') {
          const matterId = typeof job.payload.matterId === 'string' ? job.payload.matterId : ''
          const title = typeof job.payload.title === 'string' ? job.payload.title : ''
          if (matterId && title.length >= 1 && title.length <= 500 && !this.ctx.storage.kv.get('topic-revision:' + matterId)) {
            sql.exec('UPDATE matter SET title = ?, updated_at = ? WHERE matter_id = ? AND user_id = ? AND deleted_at IS NULL',
              title, now, matterId, this.userId())
          }
          finishJob(sql, job.jobId, now)
        } else if (job.kind === 'revoke_reference') {
          await deliverReferenceRevocation(this.env, sql, job.jobId, job.payload)
        } else if (job.kind === 'purge_run') {
          const runId = typeof job.payload.runId === 'string' ? job.payload.runId : ''
          if (runId) {
            const response = await this.env.PI_RUNS.get(this.env.PI_RUNS.idFromName(runId)).fetch(new Request('https://pi-run/purge', { method: 'POST' }))
            if (!response.ok) throw new Error(`purge_run failed: ${response.status}`)
          }
          finishJob(sql, job.jobId, now)
        } else if (job.kind === 'check_authorization') {
          // 模型调用前回查：这里只确认授权行仍是 authorized；撤销/过期由调用方按结果降级。
          const authorizationId = typeof job.payload.authorizationId === 'string' ? job.payload.authorizationId : ''
          if (authorizationId) {
            sql.exec("SELECT authorization_id FROM authorization_record WHERE authorization_id = ? AND user_id = ? AND status = 'authorized'",
              authorizationId, this.userId()).toArray()
          }
          finishJob(sql, job.jobId, now)
        } else {
          // 其他作业由 T09/T05 的处理器注册；在处理器出现前保持待办并退避，不假装完成。
          retryJob(sql, job.jobId, now, 'handler_not_registered')
        }
      } catch {
        retryJob(sql, job.jobId, now, 'job_failed')
      }
    }
  }

  private assertVisitor(sql: SqlExecutor): void {
    const row = sql.exec('SELECT user_id, deleting_at FROM visitor WHERE user_id = ?', this.userId()).toArray()[0]
    if (!row || row.deleting_at) throw new ApiError(401, 'UNAUTHENTICATED', '会话已失效。')
  }

  private userId(): string {
    return this.ctx.id.name ?? ''
  }
}
