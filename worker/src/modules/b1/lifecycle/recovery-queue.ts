import type { CommandRequest } from '../core/command'
import { requestDigest } from '../core/command'
import { ApiError } from '../../../lib/errors'
import { uuidv7 } from '../../../lib/ids'
import type { MetricsDO } from '../../../do/metrics'

const prefix = 'cleanup:job:'
const serialKey = 'cleanup:sequence'
export type CleanupStamp = { id: string; generation: number }

export interface CleanupIntent {
  channel: 'visitor' | 'matter' | 'expiry'
  envelope: CommandRequest
  target?: string
}
export interface CleanupReply {
  status: number
  body: { data?: Record<string, unknown>; ok: boolean; error?: Record<string, unknown> }
}
interface Job {
  key: string
  id: string
  digest: string
  intent: CleanupIntent
  expected?: number
  generation?: number
  result?: CleanupReply
}

export function destructiveCommand(command: CommandRequest['command']) {
  return ['deleteDraft', 'deleteVersion', 'deleteSeries', 'profileClear', 'profileRemoveReflection', 'removeProfile',
    'labUnarchive', 'detachProfile', 'revoke', 'retractAnswer', 'labRemove', 'labReset'].includes(command.type) ||
    (command.type === 'reason' || command.type === 'clue') && command.op === 'remove'
}

const deferred = () => new ApiError(500, 'INTERNAL_ERROR', '清理进度暂时无法核实，请重试。')
const conflict = () => new ApiError(409, 'IDEMPOTENCY_CONFLICT', '同一 requestId 的请求内容不同。')

/** Visitor-owned intent survives lost RPC replies. Only the queue head may acquire a generation. */
export class CleanupQueue {
  private tail: Promise<void> = Promise.resolve()
  constructor(private storage: DurableObjectStorage, private userId: string, private metrics: () => DurableObjectStub<MetricsDO>,
    private perform: (intent: CleanupIntent, stamp: CleanupStamp) => Promise<CleanupReply>,
    private drainChildren: () => Promise<void>,
    private eraseVisitor: () => Promise<void>) {}

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(work)
    this.tail = next.then(() => {}, () => {})
    return next
  }

  private scope(intent: CleanupIntent) { return 'cleanup:' + (intent.target ?? intent.channel) }

  private receipt(intent: CleanupIntent, digest: string): CleanupReply | undefined {
    const row = this.storage.sql.exec('SELECT request_digest,result_json FROM idempotency_record WHERE user_id=? AND scope_id=? AND request_id=? AND expires_at>=?',
      this.userId, this.scope(intent), intent.envelope.requestId, Date.now()).toArray()[0]
    if (!row) return
    if (row.request_digest !== digest) throw conflict()
    return JSON.parse(String(row.result_json))
  }

  private head() { return this.storage.kv.list<Job>({ prefix, limit: 1 })[Symbol.iterator]().next().value?.[1] }
  hasWork() { return !!this.head() }

  async submit(intent: CleanupIntent): Promise<CleanupReply> {
    const digest = await requestDigest(intent.envelope, { channel: intent.channel, target: intent.target, matterId: intent.envelope.matterId })
    // Arm before recording intent. A crash after the first write must leave a durable wakeup.
    const at = Date.now() + 10_000
    const current = await this.storage.getAlarm()
    if (current === null || current > at) await this.storage.setAlarm(at)
    return this.exclusive(async () => {
      const done = this.receipt(intent, digest)
      if (done) return done
      const key = this.storage.transactionSync(() => {
        for (const [, job] of this.storage.kv.list<Job>({ prefix })) {
          if (job.intent.envelope.requestId !== intent.envelope.requestId || this.scope(job.intent) !== this.scope(intent)) continue
          if (job.digest !== digest) throw conflict()
          return job.key
        }
        const serial = (this.storage.kv.get<number>(serialKey) ?? 0) + 1
        const key = prefix + String(serial).padStart(16, '0')
        this.storage.kv.put(serialKey, serial)
        const command = { ...intent.envelope.command }
        if (command.type === 'clue') delete command.text
        const saved = { ...intent, envelope: { ...intent.envelope, command } }
        this.storage.kv.put(key, { key, id: uuidv7(), digest, intent: saved } satisfies Job)
        return key
      })
      for (let job = this.head(); job; job = this.head()) {
        await this.apply(job)
        if (job.key === key) {
          if (!this.pendingChildren()) await this.finish(job)
          return job.result!
        }
        if (!await this.finish(job)) break
      }
      throw deferred()
    })
  }

  resume() {
    return this.exclusive(async () => {
      for (let job = this.head(); job; job = this.head()) {
        await this.apply(job)
        if (!await this.finish(job)) break
      }
    })
  }

  private pendingChildren() {
    return !!this.storage.sql.exec("SELECT 1 FROM cross_store_job WHERE status<>'done' AND kind IN ('revoke_reference','purge_matter','purge_visitor','purge_run','sync_save_state') LIMIT 1").toArray()[0]
  }

  private async apply(job: Job) {
    if (job.result) return
    if (job.generation !== undefined && job.generation !== (job.expected ?? -2) + 1) throw deferred()
    if (job.expected === undefined) {
      const state = await this.metrics().visitorRecoveryState(this.userId)
      if (state.status !== 'open' || state.generation === null) throw deferred()
      job.expected = state.generation
      this.storage.kv.put(job.key, job)
    }
    const generation = await this.metrics().beginVisitorCleanup(this.userId, job.id, job.expected, job.intent.envelope.command.type === 'profileClear')
    if (generation !== job.expected + 1) throw deferred()
    // Persist the acknowledged generation before applying the first mutation.
    job.generation = generation
    this.storage.kv.put(job.key, job)
    const result = await this.perform(job.intent, { id: job.id, generation })
    if (result.status >= 500) throw deferred()
    job.result = result
    this.storage.kv.put(job.key, job)
  }

  private async finish(job: Job) {
    if (!job.result || job.generation === undefined) return false
    await this.drainChildren()
    if (this.pendingChildren()) return false
    const full = job.intent.envelope.command.type === 'profileClear'
    // Never manufacture a full-delete tombstone from a rejected request.
    if (full && !this.storage.sql.exec('SELECT 1 FROM deleted_visitor WHERE user_id=?', this.userId).toArray()[0]) throw deferred()
    if (!await this.metrics().completeVisitorCleanup(this.userId, job.id, job.generation)) throw deferred()
    if (full) {
      await this.eraseVisitor()
    } else this.storage.transactionSync(() => {
      const now = Date.now()
      this.storage.sql.exec(`INSERT OR REPLACE INTO idempotency_record
        (user_id,scope_id,request_id,command_type,request_digest,status,http_status,result_json,created_at,expires_at)
        VALUES(?,?,?,?,?,'completed',?,?,?,?)`, this.userId, this.scope(job.intent), job.intent.envelope.requestId,
        job.intent.envelope.command.type, job.digest, job.result!.status, JSON.stringify(job.result), now, now + 86_400_000)
      this.storage.kv.delete(job.key)
    })
    return true
  }
}
