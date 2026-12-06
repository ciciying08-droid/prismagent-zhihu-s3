import { validateCommandRequest } from '@prism/shared'
import { ApiError } from '../../../lib/errors'
import { canonicalJson, sha256Hex } from '../../../lib/json'
import type { SqlExecutor } from '../../../store/schema'
import { appendMatterEvent, type EventRecord } from './events'

export interface CommandRequest {
  requestId: string
  expectedRevision?: number
  matterId?: string
  command: { type: string; [key: string]: unknown }
}

export interface CommandResult {
  data: Record<string, unknown>
  events?: Array<{ type: string; payload: Record<string, unknown> }>
  revision?: number
  /** 首次成功用户提交才更新 last_user_commit_at；生成/重放不得设置。 */
  userCommit?: boolean
}

export interface CommandContext {
  sql: SqlExecutor
  userId: string
  scopeId: string
  matterId?: string
  expiresAt?: number | null
  now: number
  requestId: string
  command: CommandRequest['command']
  expectedRevision?: number
}

export interface IdempotentOptions {
  sql: SqlExecutor
  userId: string
  scopeId: string
  now: number
  request: CommandRequest
  digest: string
  matterId?: string
  expiresAt?: number | null
}

export interface IdempotentOutcome {
  data: Record<string, unknown>
  replayed: boolean
}

export function parseCommandRequest(value: unknown): CommandRequest {
  // T02 的线上入口校验是唯一实现：闭合信封、UUIDv7、命令参数、修订号、未知命令/字段都在这里。
  const result = validateCommandRequest(value)
  if (!result.ok) throw new ApiError(result.status, result.error.code, result.error.message, result.error.details)
  return {
    requestId: result.value.requestId,
    expectedRevision: result.value.expectedRevision,
    matterId: result.value.matterId,
    command: result.value.command as CommandRequest['command'],
  }
}

export function requestDigest(request: CommandRequest, extra?: unknown): Promise<string> {
  return sha256Hex(canonicalJson({ command: request.command, expectedRevision: request.expectedRevision ?? null, extra: extra ?? null }))
}

export function cleanupIdempotency(sql: SqlExecutor, now: number): void {
  sql.exec(`DELETE FROM idempotency_record WHERE expires_at < ? AND status <> 'processing'
    AND request_id IN (SELECT request_id FROM idempotency_record WHERE expires_at < ? AND status <> 'processing' LIMIT 100)`, now, now)
}

export function executeIdempotent(options: IdempotentOptions, work: (context: CommandContext) => CommandResult): IdempotentOutcome {
  const { sql, userId, scopeId, now, request, digest, matterId, expiresAt } = options
  cleanupIdempotency(sql, now)
  const existing = sql.exec('SELECT * FROM idempotency_record WHERE user_id = ? AND scope_id = ? AND request_id = ?',
    userId, scopeId, request.requestId).toArray()[0]
  if (existing) {
    if (existing.request_digest !== digest) throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', '同一 requestId 的请求内容不同。')
    if (existing.status !== 'completed') throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', '同一 requestId 的请求仍在处理中。')
    return { data: existing.result_json ? JSON.parse(String(existing.result_json)) as Record<string, unknown> : {}, replayed: true }
  }
  sql.exec(`INSERT INTO idempotency_record
    (user_id, scope_id, request_id, command_type, request_digest, status, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, 'processing', ?, ?)`,
  userId, scopeId, request.requestId, request.command.type, digest, now, now + 24 * 60 * 60 * 1000)

  const result = work({ sql, userId, scopeId, matterId, expiresAt, now, requestId: request.requestId, command: request.command, expectedRevision: request.expectedRevision })
  let seq: number | undefined
  for (const event of result.events ?? []) {
    if (scopeId === 'visitor') throw new Error('visitor command returned matter event')
    seq = appendMatterEvent(sql, scopeId, event.type, event.payload, now)
  }
  if (matterId && result.userCommit && (expiresAt === null || expiresAt === undefined || now < expiresAt)) {
    sql.exec('UPDATE matter_state SET last_user_commit_at = MAX(COALESCE(last_user_commit_at, ?), ?) WHERE matter_id = ?', now, now, matterId)
  }
  const payload: Record<string, unknown> = { ...result.data }
  if (seq !== undefined) payload.seq = seq
  if (result.revision !== undefined) payload.revision = result.revision
  sql.exec(`UPDATE idempotency_record SET status = 'completed', http_status = 200, result_json = ?
    WHERE user_id = ? AND scope_id = ? AND request_id = ?`, JSON.stringify(payload), userId, scopeId, request.requestId)
  return { data: payload, replayed: false }
}

export function assertCommandFields(command: Record<string, unknown>, allowed: readonly string[]): void {
  const unknown = Object.keys(command).filter((key) => !allowed.includes(key))
  if (unknown.length > 0) throw new ApiError(400, 'INVALID_ARGUMENT', '命令包含未知字段。', { field: unknown[0] })
}

export function assertRevision(actual: number, expected: number | undefined, what = '对象'): void {
  if (expected === undefined || actual !== expected) {
    throw new ApiError(409, 'REVISION_CONFLICT', `${what}已被修改，请刷新后重试。`, { currentRevision: actual })
  }
}

export function eventPatch(set: Record<string, unknown>): { type: string; payload: Record<string, unknown> } {
  return { type: 'patch', payload: { set } }
}

export function eventMessage(message: Record<string, unknown>): { type: string; payload: Record<string, unknown> } {
  return { type: 'message', payload: { message } }
}

export function eventNode(node: Record<string, unknown>): { type: string; payload: Record<string, unknown> } {
  return { type: 'node', payload: { node } }
}

export type { EventRecord }
