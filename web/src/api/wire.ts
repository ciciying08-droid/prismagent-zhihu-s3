import type { Command } from './client'

/**
 * 命令过“线”：模拟发给后端时的 JSON 往返。本地适配器和 tests/commands.mjs 共用。
 * 本文件没有运行时依赖，Node 可以直接运行。
 */

/** 按 JSON 语义比较：值为 undefined 的字段视为不存在（JSON 本来就不传它们），其余必须完全一致。 */
export function sameData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false
  const keys = (o: object) => Object.keys(o).filter((k) => (o as Record<string, unknown>)[k] !== undefined)
  const ka = keys(a),
    kb = keys(b)
  if (ka.length !== kb.length) return false
  return ka.every((k) => sameData((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
}

/** 把命令做一次 JSON 往返；结果与原值不同（含函数、Date、NaN、类实例等）时报错。 */
export function overWire<T extends { type: string }>(command: T): T {
  let wire: T
  try {
    wire = JSON.parse(JSON.stringify(command))
  } catch {
    throw Error('命令无法序列化：' + command.type)
  }
  if (!sameData(command, wire)) throw Error('命令不是纯数据：' + command.type)
  return wire
}

// 待 T02 替换：在线适配器的传输契约（04 §1–3）。
export interface CommandEnvelope {
  requestId: string
  expectedRevision?: number
  matterId?: string
  command: Command | { type: 'openDraft' | 'resolvePendingChange'; [key: string]: unknown }
}
export interface CommandData {
  seq?: number
  revision?: number
  created?: string
  taskId?: string
  versionId?: string
  versionNumber?: number
  notice?: string
}
export interface ApiErrorBody {
  code: string
  message: string
  details?: { reason?: string; currentRevision?: number; retryAfterMs?: number; [key: string]: unknown }
}
export interface WorkspaceEvent {
  type: 'workspace'
  seq: number
  changed: ('matters' | 'versions' | 'profiles' | 'reflections' | 'experiments')[]
}

export interface SseFrame {
  id?: string
  event: string
  data: string
}

export type StopReason = { kind: 'gone' | 'protocol' | 'auth' | 'fatal'; cause?: unknown; matterId?: string }
export interface RemoteOptions {
  onStop?: (reason: StopReason, channel: 'matter' | 'workspace') => void
  schedule?: (ms: number, fire: () => void) => () => void
  streamReadTimeoutMs?: number
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  base?: string
  newRequestId?: () => string
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  whenVisible?: (signal: AbortSignal) => Promise<void>
  whenResumed?: (signal: AbortSignal) => Promise<void>
  now?: () => number
  idleCloseMs?: number
  idleCloseToleranceMs?: number
  backoff?: (attempt: number) => number
  commandRetries?: number
  sessionTimeoutMs?: number
  requestTimeoutMs?: number
  connectTimeoutMs?: number
  maxAuthRenewals?: number
  onRevisionConflict?: (info: { command: CommandEnvelope['command']; matterId: string | null; currentRevision?: number }) => Promise<number | null>
}
