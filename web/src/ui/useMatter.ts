import { useEffect, useMemo, useRef, useState } from 'react'
import { appendTextChunk } from '@prism/shared'
import type { AnyPrismClient, ClientMatterEvent, MatterConnection } from '../api/client'
import type { OfflineMatter, RuleMatter as Matter } from '@prism/shared/domain/types'
import { presentLabConditions } from '../api/conditionView.ts'

const RESYNC = Symbol('resync')

/**
 * 把事件归并进事项状态。同一事件重复到达结果不变：
 * 旧 seq 丢弃；消息、节点按 id；逐字片段按 offset。片段对不上时要求重新拿完整状态。
 */
export function reduce(m: Matter | undefined, ev: ClientMatterEvent): Matter | undefined | typeof RESYNC {
  if (ev.type === 'snapshot') return ev.matter
  if (ev.type === 'gone') return m
  if (!m) return RESYNC
  if (ev.seq < m.seq) return m
  const seq = Math.max(m.seq, ev.seq)
  switch (ev.type) {
    case 'patch': {
      // 被删除的字段以 null 送达
      const next = { ...m, ...ev.set, seq } as Record<string, unknown>
      for (const [k, v] of Object.entries(ev.set)) if (v === null) delete next[k]
      return next as unknown as Matter
    }
    case 'message': {
      const i = m.messages.findIndex((x) => x.id === ev.message.id)
      const messages = [...m.messages]
      if (i < 0) messages.push(ev.message)
      else messages[i] = ev.message
      return { ...m, messages, seq }
    }
    case 'text': {
      const i = m.messages.findIndex((x) => x.id === ev.message)
      if (i < 0) return RESYNC
      const msg = m.messages[i]
      if (Number.isSafeInteger(ev.offset) && ev.offset >= 0 && ev.offset < msg.text.length && ev.offset + ev.chunk.length <= msg.text.length &&
          msg.text.slice(ev.offset, ev.offset + ev.chunk.length) === ev.chunk) {
        return seq === m.seq ? m : { ...m, seq }
      }
      const nextText = appendTextChunk(msg.text, ev.offset, ev.chunk)
      if (!nextText.ok) return RESYNC
      const messages = [...m.messages]
      messages[i] = { ...msg, text: nextText.text }
      return { ...m, messages, seq }
    }
    case 'node':
      return m.clues.some((n) => n.id === ev.node.id)
        ? m
        : { ...m, clues: [...m.clues, ev.node], seq }
  }
}

export const RESTART_BASE_MS = 1000
export const RESTART_MAX_MS = 60_000

/**
 * watch 停止（连续五次协议错误、不可重试的错误等）后重新订阅前的等待：1 秒起翻倍，封顶约 60 秒，
 * 抖动只向下取，保证不超过上限。期间收到过事件就从 1 秒重新算。
 */
export function restartDelay(failures: number, random: () => number = Math.random): number {
  const base = Math.min(RESTART_MAX_MS, RESTART_BASE_MS * 2 ** Math.max(0, failures - 1))
  return Math.round(base * (0.8 + 0.2 * random()))
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve()
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done)
  })
}

export interface MatterSink {
  current(): Matter | undefined
  commit(next: Matter): void
  gone(): void
  connection(status: MatterConnection): void
}

/**
 * 跟随一个事项直到取消或事项消失。watch 自己处理断线重连；它抛错表示已经停止，
 * 这里按 restartDelay 退避后带着最后的 seq 重新订阅，不会形成每秒一次的重连循环。
 */
export async function followMatter(api: Pick<AnyPrismClient, 'watch'>, id: string, signal: AbortSignal, sink: MatterSink,
  { sleep = abortableSleep, random = Math.random }: { sleep?: (ms: number, signal: AbortSignal) => Promise<void>; random?: () => number } = {}) {
  let since: number | undefined = sink.current()?.seq
  let failures = 0
  while (!signal.aborted) {
    let progressed = false
    try {
      let resync = false
      for await (const ev of api.watch(id, since, signal, status => {
        if (!signal.aborted) sink.connection(status)
      })) {
        if (ev.type === 'gone') {
          sink.gone()
          return
        }
        progressed = true
        const current = sink.current()
        const next = reduce(current, ev)
        if (next === RESYNC) {
          resync = true
          break
        }
        if (next !== current && next) sink.commit(next)
        since = sink.current()?.seq
      }
      if (!resync) return
      since = undefined
      failures = 0
    } catch {
      if (signal.aborted) return
      failures = progressed ? 1 : failures + 1
      await sleep(restartDelay(failures, random), signal)
    }
  }
}

/**
 * 订阅一个事项。所有页面都从这里取同一份事项状态，不各自保存副本。
 * seed 是工作区里已有的同一事项（来自上一次命令的返回），用来避免首屏空白；
 * 订阅随后用 seq 校正。断线后带着最后的 seq 重连。
 */
export function useMatter(api: AnyPrismClient, id: string | null, seed?: OfflineMatter) {
  const [state, setState] = useState<{ id: string | null; m?: Matter; gone: boolean }>({
    id: null,
    gone: false,
  })
  const [connection, setConnection] = useState<{ id: string; status: MatterConnection }>()
  let current = state
  if (state.id !== id) {
    current = { id, m: seed, gone: false }
    setState(current)
  }
  const ref = useRef<Matter | undefined>(undefined)
  ref.current = current.m
  useEffect(() => {
    if (!id) return
    const abort = new AbortController()
    const signal = abort.signal
    void followMatter(api, id, signal, {
      current: () => ref.current,
      commit: next => { ref.current = next; setState({ id, m: next, gone: false }) },
      gone: () => setState({ id, m: undefined, gone: true }),
      connection: status => setConnection({ id, status }),
    })
    return () => abort.abort()
  }, [api, id])
  async function refresh(signal: AbortSignal): Promise<Matter> {
    if (!id) throw Error('请重新打开事项。')
    for await (const ev of api.watch(id, undefined, signal)) {
      signal.throwIfAborted()
      if (ev.type === 'gone') {
        setState({id, gone:true})
        throw Error('事项已过期或删除。')
      }
      if (ev.type !== 'snapshot') continue
      const latest = ref.current
      const m = latest?.id === id && latest.seq > ev.seq ? latest : ev.matter
      ref.current = m
      setState({id, m, gone:false})
      return m
    }
    throw Error('未能刷新主张，请重试。')
  }
  const matter = useMemo(() => presentLabConditions(current.m), [current.m])
  return { m: matter, gone: current.gone, refresh, connection: connection?.id === id ? connection.status : undefined }
}
