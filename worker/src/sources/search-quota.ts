import type { MetricsDO } from '../do/metrics'
import type { Env } from '../env'
import { readCapped } from './web-reader'
import { search, SEARCH_LIMITS, type SearchEndpoint, type SearchEnv, type SearchResult } from './zhihu'

type Denial = Extract<SearchResult, { ok: false }>
export type SearchPermit = { ok: true; until: number } | Denial
export type QuotaReading = { ok: true; remaining: Record<SearchEndpoint, number | null> } | Denial

const QUOTA_URL = 'https://developer.zhihu.com/api/v1/quota?APIIDs=zhihu_search,global_search'

function remainingFor(rows: unknown[], endpoint: SearchEndpoint): number | null {
  const matches = rows.filter(row => row && typeof row === 'object' && 'APIID' in row && row.APIID === endpoint)
  if (matches.length !== 1) return null
  const { TotalQuota: total, TotalUsed: used, RemainingQuota: remaining } = matches[0] as Record<string, unknown>
  const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
  if (!count(total) || !count(used) || !count(remaining) || used > total || remaining > total - used) return null
  return remaining
}

/** Unmetered, account-level lookup. The quota service never receives the query or matter identity. */
export async function readZhihuQuota(secret: string, fetcher: typeof fetch): Promise<QuotaReading> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), SEARCH_LIMITS.timeoutMs)
  try {
    const response = await fetcher(QUOTA_URL, { redirect: 'manual', signal: controller.signal,
      headers: { Authorization: 'Bearer ' + secret, 'X-Request-Timestamp': String(Math.floor(Date.now() / 1000)) } })
    if (!response.ok) {
      await response.body?.cancel()
      if (response.status === 429) return { ok: false, reason: 'rate_limited' }
      return { ok: false, reason: [401, 403].includes(response.status) ? 'auth' : 'unavailable' }
    }
    const body = JSON.parse(await readCapped(response, 64 * 1024))
    if (body?.Code === 20001) return { ok: false, reason: 'auth' }
    if (body?.Code === 30001) return { ok: false, reason: 'rate_limited' }
    if (body?.Code !== 0 || !Array.isArray(body.Data)) return { ok: false, reason: 'unavailable' }
    return { ok: true, remaining: {
      zhihu_search: remainingFor(body.Data, 'zhihu_search'), global_search: remainingFor(body.Data, 'global_search'),
    } }
  } catch {
    return { ok: false, reason: 'unavailable' }
  } finally {
    clearTimeout(timeout)
  }
}

/** The matter owner supplies a fresh ownership, mode and source check at the send boundary. */
export async function guardedSearch(env: SearchEnv & Pick<Env, 'METRICS'>, endpoint: SearchEndpoint, query: string,
  allowed: () => boolean | Promise<boolean>, fetcher: typeof fetch = fetch): Promise<SearchResult> {
  try {
    if (!await allowed()) return { ok: false, reason: 'auth' }
    if (env.ZHIHU_MODE === 'fake') return search(env, endpoint, query, fetcher)
    if (env.ZHIHU_MODE !== 'live') return { ok: false, reason: 'unavailable' }
    if (!env.ZHIHU_ACCESS_SECRET?.trim()) return { ok: false, reason: 'auth' }
    const metrics = (env.METRICS as DurableObjectNamespace<MetricsDO>).getByName('global')
    const permit = await metrics.claimZhihuSearch(endpoint)
    if (!permit.ok) return permit
    if (!await allowed()) return { ok: false, reason: 'auth' }
    if (Date.now() >= permit.until) return { ok: false, reason: 'unavailable' }
    return search(env, endpoint, query, fetcher)
  } catch {
    return { ok: false, reason: 'unavailable' }
  }
}
