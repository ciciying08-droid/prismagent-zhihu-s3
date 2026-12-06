import { EVENT_RETENTION_HOURS, EVENT_RETENTION_MAX_COUNT, SSE_HEARTBEAT_SECONDS, SSE_IDLE_TIMEOUT_SECONDS } from '@prism/shared'
import type { ThinkingEvent } from '@prism/shared'
import type { SqlExecutor } from '../../../store/schema'
import { ApiError } from '../../../lib/errors'
import { projectMatter, projectWorkspace } from './projection'

export interface EventRecord {
  seq: number
  type: string
  payload: Record<string, unknown>
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

export function eventRows(sql: SqlExecutor, scopeId: string, since: number): EventRecord[] {
  return sql.exec('SELECT seq, event_type, payload_json FROM event_log WHERE scope_id = ? AND seq > ? ORDER BY seq', scopeId, since).toArray().map((item) => ({
    seq: Number(item.seq), type: text(item.event_type), payload: JSON.parse(text(item.payload_json)) as Record<string, unknown>,
  }))
}

export function appendMatterEvent(sql: SqlExecutor, matterId: string, type: string, payload: Record<string, unknown>, now = Date.now()): number {
  const state = sql.exec('SELECT seq_high, event_floor_seq FROM matter_state WHERE matter_id = ?', matterId).one()
  const seq = Number(state.seq_high) + 1
  sql.exec('UPDATE matter_state SET seq_high = ? WHERE matter_id = ?', seq, matterId)
  sql.exec('INSERT INTO event_log (scope_id, seq, event_type, payload_json, created_at) VALUES (?, ?, ?, ?, ?)',
    matterId, seq, type, JSON.stringify({ type, seq, ...payload }), now)
  trimEvents(sql, matterId, now)
  return seq
}

export function appendGoneEvent(sql: SqlExecutor, matterId: string, now = Date.now()): number {
  return appendMatterEvent(sql, matterId, 'gone', { reason: 'deleted' }, now)
}

/**
 * T04b 删除事项时调用：同一事务清掉旧事件、把 floor 推到 seq_high+1，再追加新 snapshot。
 * 调用方负责在删除目录行/事项行之前完成；清理后旧订阅按 floor 自动收到新 snapshot 或 gone。
 */
export function resetMatterEvents(sql: SqlExecutor, matterId: string, snapshot: Record<string, unknown>, now = Date.now()): number {
  const state = sql.exec('SELECT seq_high FROM matter_state WHERE matter_id = ?', matterId).one()
  const high = Number(state.seq_high)
  sql.exec('DELETE FROM event_log WHERE scope_id = ? AND seq <= ?', matterId, high)
  sql.exec('UPDATE matter_state SET event_floor_seq = ? WHERE matter_id = ?', high + 1, matterId)
  return appendMatterEvent(sql, matterId, 'snapshot', { matter: { ...snapshot, seq: high + 1 } }, now)
}

export function appendWorkspaceEvent(sql: SqlExecutor, userId: string, changed: readonly string[], now = Date.now()): number {
  let scope = sql.exec('SELECT seq_high FROM event_scope WHERE scope_id = ?', userId).toArray()[0]
  if (!scope) {
    sql.exec('INSERT INTO event_scope (scope_id, seq_high) VALUES (?, 0)', userId)
    scope = { seq_high: 0 }
  }
  const seq = Number(scope.seq_high) + 1
  sql.exec('UPDATE event_scope SET seq_high = ? WHERE scope_id = ?', seq, userId)
  const payload = { type: 'workspace', seq, changed }
  sql.exec('INSERT INTO event_log (scope_id, seq, event_type, payload_json, created_at) VALUES (?, ?, ?, ?, ?)',
    userId, seq, 'workspace', JSON.stringify(payload), now)
  trimEvents(sql, userId, now, 'event_scope', 'seq_high')
  return seq
}

function trimEvents(sql: SqlExecutor, scopeId: string, now: number, scopeTable = 'matter_state', highColumn = 'seq_high'): void {
  const high = Number(sql.exec(`SELECT ${highColumn} AS high FROM ${scopeTable} WHERE ${scopeTable === 'matter_state' ? 'matter_id' : 'scope_id'} = ?`, scopeId).one().high)
  const countFloor = high - EVENT_RETENTION_MAX_COUNT
  const cutoff = now - EVENT_RETENTION_HOURS * 60 * 60 * 1000
  const old = sql.exec('SELECT MAX(seq) AS max_seq FROM event_log WHERE scope_id = ? AND (seq <= ? OR created_at < ?)', scopeId, countFloor, cutoff).one()
  const maxOld = old.max_seq === null || old.max_seq === undefined ? 0 : Number(old.max_seq)
  if (maxOld <= 0) return
  sql.exec('DELETE FROM event_log WHERE scope_id = ? AND seq <= ?', scopeId, maxOld)
  const floor = maxOld + 1
  if (scopeTable === 'matter_state') {
    sql.exec('UPDATE matter_state SET event_floor_seq = MAX(event_floor_seq, ?) WHERE matter_id = ?', floor, scopeId)
  } else {
    sql.exec('UPDATE event_scope SET event_floor_seq = MAX(event_floor_seq, ?) WHERE scope_id = ?', floor, scopeId)
  }
}

function snapshotEvent(sql: SqlExecutor, matterId: string): EventRecord {
  const state = sql.exec('SELECT seq_high FROM matter_state WHERE matter_id = ?', matterId).one()
  const seq = Number(state.seq_high)
  return { seq, type: 'snapshot', payload: { type: 'snapshot', seq, matter: projectMatter(sql, matterId, seq) } }
}

function encodeSse(event: EventRecord): Uint8Array {
  return new TextEncoder().encode(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event.payload)}\n\n`)
}

// On an up-to-date cursor, send a comment so the first bytes need not wait for a new event.
function heartbeat(): Uint8Array {
  return new TextEncoder().encode(': ping\n\n')
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export interface StreamOptions {
  terminalSeq?: () => number | undefined
  heartbeatMs?: number
  idleMs?: number
  signal?: AbortSignal
  allowed?: () => Promise<boolean>
  onThinking?: (listener: (event: ThinkingEvent) => void) => () => void
}

export function matterSse(sql: SqlExecutor, matterId: string, since: number | undefined, options: StreamOptions = {}): Response {
  const state = sql.exec('SELECT seq_high, event_floor_seq FROM matter_state WHERE matter_id = ?', matterId).toArray()[0]
  if (!state) throw new ApiError(404, 'NOT_FOUND', '事项不存在。')
  const high = Number(state.seq_high)
  const floor = Number(state.event_floor_seq)
  const heartbeatMs = options.heartbeatMs ?? SSE_HEARTBEAT_SECONDS * 1000
  const idleMs = options.idleMs ?? SSE_IDLE_TIMEOUT_SECONDS * 1000
  let closed = false
  let stopThinking: (() => void) | undefined
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let cursor = since ?? -1
      let lastBusiness = Date.now()
      let lastBeat = Date.now()
      const close = () => {
        stopThinking?.()
        if (!closed) { closed = true; controller.close() }
      }
      options.signal?.addEventListener('abort', close, { once: true })
      void (async () => {
        try {
          if (options.allowed && !await options.allowed()) { close(); return }
          if (closed) return
          if (since === undefined || since < floor || since > high) {
            const snapshot = snapshotEvent(sql, matterId)
            controller.enqueue(encodeSse(snapshot))
            cursor = snapshot.seq
            lastBusiness = Date.now()
          } else {
            const events = eventRows(sql, matterId, cursor)
            if (events.length === 0) {
              controller.enqueue(heartbeat())
              lastBeat = Date.now()
            }
            for (const event of events) {
              controller.enqueue(encodeSse(event))
              cursor = event.seq
              lastBusiness = Date.now()
              if (event.type === 'gone') { close(); return }
            }
          }
          let thinking: { event: ThinkingEvent; afterSeq: number }[] = []
          let sent = 0
          let queued = 0
          const encoder = new TextEncoder()
          stopThinking = options.onThinking?.(event=>{
            const size = 'chunk' in event ? event.chunk.length : 0
            if (queued + size > 16_000) return
            // Keep transient events in order with the durable placeholder, retry reset and final message.
            const state = sql.exec('SELECT seq_high FROM matter_state WHERE matter_id = ?', matterId).toArray()[0]
            if (!state) return
            const afterSeq = Number(state.seq_high)
            const last = thinking.at(-1)
            if ('chunk' in event && last?.afterSeq === afterSeq && 'chunk' in last.event &&
                last.event.message === event.message && last.event.offset + last.event.chunk.length === event.offset) {
              last.event.chunk += event.chunk
            } else thinking.push({ event: { ...event }, afterSeq })
            queued += size
          })
          const flushThinking = (beforeSeq: number) => {
            while (sent < thinking.length && thinking[sent].afterSeq < beforeSeq) {
              if ((controller.desiredSize ?? 0) <= -8) break
              const { event } = thinking[sent++]
              controller.enqueue(encoder.encode(`event: thinking\ndata: ${JSON.stringify(event)}\n\n`))
            }
          }
          while (!closed) {
            await sleep(250)
            if (closed || options.allowed && !await options.allowed()) { close(); return }
            // Purge can erase the SQL log between two subscriber polls.
            const terminal = options.terminalSeq?.()
            if (terminal !== undefined) {
              controller.enqueue(encodeSse({seq:terminal,type:'gone',payload:{seq:terminal,type:'gone',reason:'deleted'}}))
              close()
              return
            }
            const now = Date.now()
            for (const event of eventRows(sql, matterId, cursor)) {
              if (event.type !== 'gone') flushThinking(event.seq)
              controller.enqueue(encodeSse(event))
              cursor = event.seq
              lastBusiness = now
              if (event.type === 'gone') { close(); return }
            }
            flushThinking(Infinity)
            thinking = []
            sent = 0
            queued = 0
            if (now - lastBeat >= heartbeatMs) {
              controller.enqueue(heartbeat())
              lastBeat = now
            }
            if (now - lastBusiness >= idleMs) { close(); return }
          }
        } catch {
          close()
        }
      })()
    },
    cancel() { closed = true; stopThinking?.() },
  })
  return new Response(stream, {
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' },
  })
}

export function workspaceSse(sql: SqlExecutor, userId: string, since: number | undefined, options: StreamOptions = {}): Response {
  const scope = sql.exec('SELECT seq_high FROM event_scope WHERE scope_id = ?', userId).toArray()[0]
  const high = scope ? Number(scope.seq_high) : 0
  let closed = false
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let cursor = since ?? high
      let lastBeat = Date.now()
      const close = () => { if (!closed) { closed = true; controller.close() } }
      options.signal?.addEventListener('abort', close, { once: true })
      void (async () => {
        try {
          // 全删进入 deleting 后，在途工作区订阅直接关闭（04 §3.3）；
          // 即使 purge 的清理稍后完成，也不能让旧订阅继续等。
          const visitorGone = (): boolean => {
            const visitor = sql.exec('SELECT deleting_at FROM visitor WHERE user_id = ?', userId).toArray()[0]
            return !visitor || visitor.deleting_at !== null
          }
          if (visitorGone() || options.allowed && !await options.allowed() || closed) {
            close()
            return
          }
          const events = eventRows(sql, userId, cursor)
          if (events.length === 0) {
            controller.enqueue(heartbeat())
            lastBeat = Date.now()
          }
          for (const event of events) {
            controller.enqueue(encodeSse(event))
            cursor = event.seq
          }
          while (!closed) {
            await sleep(250)
            if (visitorGone() || options.allowed && !await options.allowed() || closed) {
              close()
              return
            }
            const now = Date.now()
            for (const event of eventRows(sql, userId, cursor)) {
              controller.enqueue(encodeSse(event))
              cursor = event.seq
            }
            if (now - lastBeat >= (options.heartbeatMs ?? SSE_HEARTBEAT_SECONDS * 1000)) {
              controller.enqueue(heartbeat())
              lastBeat = now
            }
          }
        } catch { close() }
      })()
    },
    cancel() { closed = true },
  })
  return new Response(stream, {
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' },
  })
}

export function workspaceSnapshot(sql: SqlExecutor, userId: string): Record<string, unknown> {
  const scope = sql.exec('SELECT seq_high FROM event_scope WHERE scope_id = ?', userId).toArray()[0]
  const revision = scope ? Number(scope.seq_high) : 0
  return projectWorkspace(sql, userId, revision)
}
