import { locateQuote } from '../../ai/validate'
import { uuidv7 } from '../../lib/ids'
import type { SqlExecutor } from '../../store/schema'
import { allowedUrl } from '../../sources/web-reader'
import type { ZhihuItem } from '../../sources/zhihu'
import { appendMatterEvent } from '../b1/core/events'
import { projectClues, projectGeneration } from '../b1/core/projection'

const HIGHLIGHT = /<\/?em>/gi
export const searchSummaryText = (summary: string) => summary.replace(HIGHLIGHT, '').trim()
/** 摘要里写进材料卡的最大字数，避免把整段摘要当成逐字引文存下来。 */
const SUMMARY_QUOTE_MAX = 200

export interface Registered { sourceId: string; evidenceId: string; status: string }

/** 比较来源时忽略追踪参数，保留能区分内容的业务参数；展示仍使用原链接。 */
export function canonicalSource(raw: string) {
  const url = allowedUrl(raw)
  if (!url) return null
  for (const key of [...url.searchParams.keys()]) if (/^utm_/i.test(key)) url.searchParams.delete(key)
  url.searchParams.sort()
  url.hash = ''
  return url.href
}

export function registerSearchItem(sql: SqlExecutor, matterId: string, platform: 'zhihu' | 'web', item: ZhihuItem, now: number,
  options: { sample?: boolean } = {}): Registered {
  // 知乎与全网检索返回同一网址时合并为一张卡（不分平台），后续结果顺延补足。
  const key = item.url && canonicalSource(item.url)
  const sample = options.sample ? 1 : 0
  if (key) {
    const found = sql.exec(`SELECT s.source_id,s.url,e.evidence_id,e.card_status FROM material_source s
      JOIN evidence e ON e.source_id=s.source_id AND e.matter_id=s.matter_id
      WHERE s.matter_id=? AND s.is_sample=? AND e.source_message_id IS NULL AND s.url IS NOT NULL`,
      matterId, sample).toArray().find(row => canonicalSource(String(row.url)) === key)
    if (found) return { sourceId: String(found.source_id), evidenceId: String(found.evidence_id), status: String(found.card_status) }
  }
  const summary = searchSummaryText(item.summary)
  // 只有服务端自制样本已有摘引依据。未获展示许可的第三方结果保留来源和状态。
  const quote = sample ? (summary.match(/^[^。！？!?]+[。！？!?]?/u)?.[0] ?? '').slice(0, SUMMARY_QUOTE_MAX) : ''
  const status = summary ? 'summary_only' : 'link_only'
  const sourceId = uuidv7(now)
  const evidenceId = uuidv7(now)
  sql.exec(`INSERT INTO material_source(source_id,matter_id,platform,url,title,author,published_at,retrieved_at,fetch_status,
    is_sample,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,'not_fetched',?,?,?)`, sourceId, matterId, platform, key ? item.url : null,
  item.title || null, item.author, platform === 'zhihu' && item.createdAt ? item.createdAt * 1000 : null, now, sample, now, now)
  sql.exec(`INSERT INTO evidence(evidence_id,matter_id,source_id,card_status,quote_text,quote_location,quote_note,is_sample,
    created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`, evidenceId, matterId, sourceId, status, quote || null,
  quote ? 'ContentText' : null, quote ? (platform === 'zhihu' ? '摘自知乎搜索摘要' : '摘自全网搜索摘要') : null, sample, now, now)
  return { sourceId, evidenceId, status }
}

/** `pageText`：`undefined` 表示尚未读取，`null` 表示读取失败，字符串是已读到的页面文字（只在内存中使用）。 */
export interface PastedMaterial { text: string; messageId: string; link?: { url: string; pageText?: string | null } }

/** 用户粘贴的文字或链接。读页成功且找到同一句话时升为 `verified`；读页失败只降为 `link_only`，不报错。 */
export function registerPasted(sql: SqlExecutor, matterId: string, pasted: PastedMaterial, now: number): Registered {
  const sourceId = uuidv7(now)
  const evidenceId = uuidv7(now)
  const link = pasted.link
  const fetchStatus = !link || link.pageText === undefined ? 'not_fetched' : link.pageText === null ? 'unavailable' : 'available'
  const hit = link?.pageText ? locateQuote(link.pageText, pasted.text) : null
  const quote = hit && link?.pageText ? link.pageText.slice(hit.start, hit.end) : null
  const status = quote ? 'verified' : link && !pasted.text.trim() ? 'link_only' : 'user_reported'

  sql.exec(`INSERT INTO material_source(source_id,matter_id,platform,url,title,retrieved_at,fetch_status,is_sample,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,0,?,?)`, sourceId, matterId, link ? 'web' : 'user', link?.url ?? null, null,
  typeof link?.pageText === 'string' ? now : null, fetchStatus, now, now)
  sql.exec(`INSERT INTO evidence(evidence_id,matter_id,source_id,card_status,quote_text,quote_location,quote_note,user_text,
    source_message_id,is_sample,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,0,?,?)`,
  evidenceId, matterId, sourceId, status, quote, quote ? '网页正文' : null, quote ? '读取原文页面后逐字核对' : null,
  status === 'user_reported' || status === 'verified' ? pasted.text : null, pasted.messageId, now, now)
  return { sourceId, evidenceId, status }
}

/** 材料变动后的统一推送：材料卡先于关系出现（核对中先显示来源）。 */
export function publishMaterials(sql: SqlExecutor, matterId: string, missingMaterial: boolean, now = Date.now()): number {
  sql.exec('UPDATE matter_state SET is_missing_material=?,updated_at=? WHERE matter_id=?', missingMaterial ? 1 : 0, now, matterId)
  return appendMatterEvent(sql, matterId, 'patch', { set: { clues: projectClues(sql, matterId), missingMaterial, ...projectGeneration(sql, matterId) } }, now)
}
