// T07 知乎检索（02 §1.1「知乎检索」，外部依赖实测 §2）。只读 REST，由 B4 直接调用，不交给模型当工具。
// ZHIHU_MODE=fake 时只用有界假响应，字段形状与官方字段字典一致。

import { allowedUrl, readCapped } from './web-reader'

export interface ZhihuItem {
  contentId: string
  title: string
  /** 搜索摘要（可能含 <em> 高亮标签），不是全文。 */
  summary: string
  author: string | null
  url: string | null
  /** 秒级 Unix 时间戳；字典没有承诺逐条返回，缺失即未知。 */
  editedAt: number | null
  createdAt?: number
}

export type SearchEndpoint = 'zhihu_search' | 'global_search'
export type SearchResult = { ok: true; items: ZhihuItem[] } | { ok: false; reason: 'unavailable' | 'rate_limited' | 'auth' }

/** 02：每批最多 4 个检索词 × 2 个端点，站内和全网 `Count` 均取 10。 */
export const SEARCH_LIMITS = { queries: 4, count: 10, timeoutMs: 8000 } as const
const BASE = 'https://developer.zhihu.com/api/v1/content/'

interface RawItem { Title?: unknown; ContentID?: unknown; ContentText?: unknown; AuthorName?: unknown; Url?: unknown; EditTime?: unknown; CreateTime?: unknown }

const str = (value: unknown): string => typeof value === 'string' ? value : ''

export function parseItems(body: unknown): ZhihuItem[] {
  const raw = (body as { Data?: { Items?: RawItem[] } } | null)?.Data?.Items
  if (!Array.isArray(raw)) return []
  return raw.slice(0, SEARCH_LIMITS.count).flatMap(item => {
    if (!item || typeof item !== 'object') return []
    const contentId = str(item.ContentID).trim()
    if (!contentId) return []
    const url = str(item.Url)
    return [{ contentId, title: str(item.Title).slice(0, 500), summary: str(item.ContentText).slice(0, 2000), author: str(item.AuthorName).slice(0, 200) || null,
      url: url.length <= 2048 && allowedUrl(url) ? url : null,
      ...(typeof item.CreateTime === 'number' && Number.isSafeInteger(item.CreateTime * 1000) && item.CreateTime > 0 ? { createdAt: item.CreateTime } : {}),
      editedAt: typeof item.EditTime === 'number' && Number.isFinite(item.EditTime) && item.EditTime > 0 ? item.EditTime : null }]
  })
}

export interface SearchEnv { ZHIHU_MODE?: string; ZHIHU_ACCESS_SECRET?: string }

export async function search(env: SearchEnv, endpoint: SearchEndpoint, query: string,
  fetcher: typeof fetch = fetch): Promise<SearchResult> {
  if (env.ZHIHU_MODE !== 'live') return { ok: true, items: fakeItems(endpoint, query) }
  if (!env.ZHIHU_ACCESS_SECRET) return { ok: false, reason: 'auth' }
  const url = `${BASE}${endpoint}?Query=${encodeURIComponent(query)}&Count=${SEARCH_LIMITS.count}`
  try {
    const response = await fetcher(url, { redirect: 'manual', signal: AbortSignal.timeout(SEARCH_LIMITS.timeoutMs), headers: {
      authorization: `Bearer ${env.ZHIHU_ACCESS_SECRET}`, 'X-Request-Timestamp': String(Math.floor(Date.now() / 1000)),
      'Content-Type': 'application/json' } })
    if (response.status === 429) return { ok: false, reason: 'rate_limited' }
    if (response.status === 401 || response.status === 403) return { ok: false, reason: 'auth' }
    if (!response.ok) return { ok: false, reason: 'unavailable' }
    const body = JSON.parse(await readCapped(response, 1_048_576)) as { Code?: unknown; Data?: { Items?: unknown } } | null
    if (body?.Code === 20001) return { ok: false, reason: 'auth' }
    if (body?.Code === 30001) return { ok: false, reason: 'rate_limited' }
    if (body?.Code !== 0 || !Array.isArray(body.Data?.Items)) return { ok: false, reason: 'unavailable' }
    return { ok: true, items: parseItems(body) }
  } catch {
    return { ok: false, reason: 'unavailable' }
  }
}

/** 有界假响应：同一检索词永远得到同样的少量条目，摘要含高亮标签以覆盖去标签规则。 */
export function fakeItems(endpoint: SearchEndpoint, query: string): ZhihuItem[] {
  const base = endpoint === 'zhihu_search' ? 'zhihu' : 'web'
  return [1, 2].map(n => ({
    contentId: `${base}-${n}`,
    title: `${query} 经验 ${n}`,
    summary: `有人在<em>${query}</em>时先试做了两周，再决定是否继续。`,
    author: endpoint === 'zhihu_search' ? `答主${n}` : null,
    url: `https://example.com/${base}/${n}`,
    editedAt: 1_764_000_000 + n,
  }))
}
