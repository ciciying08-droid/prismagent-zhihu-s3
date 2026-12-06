import { uuidv7 } from '../../../lib/ids'
import type { SqlExecutor } from '../../../store/schema'

export const JOB_KINDS = [
  'mirror_matter', 'sync_save_state', 'revoke_reference', 'purge_matter',
  'purge_visitor', 'check_authorization', 'mirror_archive_explanation', 'purge_run',
] as const
export type JobKind = (typeof JOB_KINDS)[number]

export interface Job {
  jobId: string
  kind: JobKind
  targetScopeId: string
  payload: Record<string, unknown>
  attemptCount: number
  nextAttemptAt: number
}

type Row = Record<string, unknown>
const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const number = (value: unknown): number => Number(value ?? 0)

export function enqueueJob(
  sql: SqlExecutor,
  kind: JobKind,
  targetScopeId: string,
  payload: Record<string, unknown>,
  now = Date.now(),
  nextAttemptAt = now,
): string {
  const jobId = uuidv7(now)
  sql.exec(`INSERT INTO cross_store_job
    (job_id, kind, target_scope_id, payload_json, status, attempt_count, next_attempt_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
  jobId, kind, targetScopeId, JSON.stringify(payload), nextAttemptAt, now, now)
  return jobId
}

export function dueJobs(sql: SqlExecutor, now = Date.now(), limit = 10): Job[] {
  return sql.exec(`SELECT * FROM cross_store_job
    WHERE status = 'pending' AND next_attempt_at <= ?
    ORDER BY next_attempt_at, created_at LIMIT ?`, now, limit).toArray().map((row: Row) => ({
    jobId: text(row.job_id),
    kind: text(row.kind) as JobKind,
    targetScopeId: text(row.target_scope_id),
    payload: JSON.parse(text(row.payload_json) || '{}') as Record<string, unknown>,
    attemptCount: number(row.attempt_count),
    nextAttemptAt: number(row.next_attempt_at),
  }))
}

export function finishJob(sql: SqlExecutor, jobId: string, now = Date.now()): void {
  sql.exec("UPDATE cross_store_job SET status = 'done', updated_at = ? WHERE job_id = ?", now, jobId)
}

export function retryJob(sql: SqlExecutor, jobId: string, now = Date.now(), error?: string): void {
  const row = sql.exec('SELECT attempt_count FROM cross_store_job WHERE job_id = ?', jobId).toArray()[0]
  if (!row) return
  const attempt = number(row.attempt_count) + 1
  const delay = Math.min(60 * 60 * 1000, 1000 * 2 ** Math.min(attempt, 12))
  sql.exec(`UPDATE cross_store_job SET attempt_count = ?, next_attempt_at = ?, updated_at = ?,
    payload_json = json_set(payload_json, '$.lastError', ?) WHERE job_id = ?`,
  attempt, now + delay, now, error ?? null, jobId)
}

export function nextJobAt(sql: SqlExecutor): number | null {
  const row = sql.exec("SELECT MIN(next_attempt_at) AS at FROM cross_store_job WHERE status = 'pending'").toArray()[0]
  return row && row.at !== null && row.at !== undefined ? number(row.at) : null
}
