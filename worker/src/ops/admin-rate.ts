import { ADMIN_AUTHORIZATION } from '@prism/shared'

export const ADMIN_RATE_OBJECT = 'admin-rate'
const WINDOW_MS = 60_000
const PREFIX = 'admin-rate:'
const CLEANUP_BATCH = 128

interface Window {
  start: number
  key: Promise<CryptoKey>
  counts: Map<string, number>
}

function windowPrefix(start: number): string {
  return `${PREFIX}${String(start).padStart(16, '0')}:`
}

/** 计数留在实例内，每窗口每来源只持久登记一次。重建后把已登记的来源按满额处理。 */
export class AdminRate {
  #window?: Window

  constructor(private readonly ctx: DurableObjectState) {}

  async take(source: string): Promise<boolean> {
    const start = Math.floor(Date.now() / WINDOW_MS) * WINDOW_MS
    if (this.#window?.start !== start) {
      this.#window = { start, key: this.prepare(start), counts: new Map() }
    }
    const window = this.#window
    const key = await window.key
    const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(source))
    if (window !== this.#window || Date.now() >= start + WINDOW_MS) return false

    const storageKey = `${windowPrefix(start)}source:${Array.from(new Uint8Array(mac, 0, 16), byte => byte.toString(16).padStart(2, '0')).join('')}`
    const count = window.counts.get(storageKey)
    if (count === undefined) {
      if (this.ctx.storage.kv.get(storageKey) !== undefined) return false
      this.ctx.storage.kv.put(storageKey, true)
      window.counts.set(storageKey, 1)
      return true
    }
    if (count >= ADMIN_AUTHORIZATION.rateLimitPerMinute) return false
    window.counts.set(storageKey, count + 1)
    return true
  }

  private prepare(start: number): Promise<CryptoKey> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const storage = this.ctx.storage
      const deadline = start + WINDOW_MS
      const scheduled = await storage.getAlarm()
      if (scheduled === null || scheduled > deadline) await storage.setAlarm(deadline)
      const seedKey = `${windowPrefix(start)}seed`
      let seed = storage.kv.get<Uint8Array<ArrayBuffer>>(seedKey)
      if (!seed) {
        seed = crypto.getRandomValues(new Uint8Array(32))
        storage.kv.put(seedKey, seed)
      }
      return crypto.subtle.importKey('raw', seed, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    })
  }

  async alarm(): Promise<void> {
    const storage = this.ctx.storage
    const now = Date.now()
    const current = Math.floor(now / WINDOW_MS) * WINDOW_MS
    const nextStart = storage.transactionSync(() => {
      const expired = [...storage.kv.list({ start: PREFIX, end: windowPrefix(current), limit: CLEANUP_BATCH })]
      for (const [key] of expired) storage.kv.delete(key)
      const first = storage.kv.list({ prefix: PREFIX, limit: 1 })[Symbol.iterator]().next().value
      return first ? Number(first[0].slice(PREFIX.length, PREFIX.length + 16)) : null
    })
    if (nextStart !== null) await storage.setAlarm(Math.max(now + 100, nextStart + WINDOW_MS))
  }
}
