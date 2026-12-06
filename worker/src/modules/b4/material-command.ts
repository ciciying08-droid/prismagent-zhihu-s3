import { appendMatterEvent } from '../b1/core/events'
// 粘贴命令先在事项事务内登记卡和 A2 任务。网页读取在提交后进行。
import { CALL_POLICY } from '../../ai/config'
import { locateQuote } from '../../ai/validate'
import { ApiError } from '../../lib/errors'
import { uuidv7 } from '../../lib/ids'
import type { SqlExecutor, TransactionRunner } from '../../store/schema'
import { allowedUrl, readPage, type Fetcher } from '../../sources/web-reader'
import { assertCommandFields, type CommandContext, type CommandResult } from '../b1/core/command'
import { hasMaterialClaim, registerMaterialBatch } from './material-check'
import { publishMaterials, registerPasted } from './materials'

const MAX_TEXT = 2000
const URL_LINE = /^https?:\/\/\S+$/iu

export interface PendingRead { evidenceId: string; sourceId: string; url: string; text: string }

/** 单独一行的来源链接可与用户贴的引句一起核对。普通段落和多链接笔记始终是用户转述。 */
function pastedSource(raw: string) {
  const lines = raw.split(/\r?\n/u)
  const links = lines.filter(line => URL_LINE.test(line.trim()))
  if (links.length === 1 && allowedUrl(links[0].trim())) {
    return { url: links[0].trim(), text: lines.filter(line => line !== links[0]).join('\n').trim() }
  }
  return { url: null, text: raw }
}

function missingMaterial(sql: SqlExecutor, matterId: string): boolean {
  return !sql.exec("SELECT 1 FROM evidence WHERE matter_id=? AND card_status<>'link_only' LIMIT 1", matterId).toArray().length
}

export function pasteMaterial(context: CommandContext): CommandResult & { read?: PendingRead } {
  assertCommandFields(context.command, ['type', 'text'])
  const { sql, now, userId, requestId } = context
  const matterId = context.matterId!
  const raw = typeof context.command.text === 'string' ? context.command.text.trim() : ''
  if (!raw || raw.length > MAX_TEXT) throw new ApiError(400, 'INVALID_ARGUMENT', '材料长度必须在 1–2000 字之间。', { field: 'text' })
  const messageId = uuidv7(now)
  sql.exec(`INSERT INTO message(message_id,matter_id,role,kind,text,is_done,place,input_type,created_at,updated_at)
    VALUES(?,?,'user','answer',?,1,'board','supplement',?,?)`, messageId, matterId, raw, now, now)
  const { url, text } = pastedSource(raw)
  const card = registerPasted(sql, matterId, { text, messageId, ...(url ? { link: { url } } : {}) }, now)
  const data: CommandResult['data'] = { evidenceId: card.evidenceId, status: card.status }
  // 若表层主张尚未建立，board 将登记此次粘贴。
  if (hasMaterialClaim(sql, matterId)) {
    const taskId = uuidv7(now)
    sql.exec(`INSERT INTO gen_task(task_id,user_id,matter_id,call_kind,purpose,target_id,trigger_request_id,status,
      max_attempts,deadline_at,created_at,updated_at) VALUES(?,?,?,'A2','material_check',?,?,'pending',?,?,?,?)`,
      taskId, userId, matterId, card.evidenceId, requestId, CALL_POLICY.A2.maxAttempts, now + CALL_POLICY.A2.timeoutMs, now, now)
    registerMaterialBatch(sql, matterId, taskId, now, card.evidenceId)
    data.taskId = taskId
  }
  appendMatterEvent(sql, matterId, 'message', { message: { id: messageId, role: 'user', kind: 'answer', text: raw, done: true, place: 'board' } }, now)
  data.seq = publishMaterials(sql, matterId, missingMaterial(sql, matterId), now)
  return { userCommit: true, data, ...(url ? { read: { evidenceId: card.evidenceId, sourceId: card.sourceId, url, text } } : {}) }
}

export async function readPastedLink(sql: SqlExecutor, matterId: string, pending: PendingRead, fetcher: Fetcher = fetch,
  stillOpen: () => boolean | Promise<boolean> = () => true, transaction: TransactionRunner = work => work()
): Promise<'verified' | 'user_reported' | 'link_only' | 'gone'> {
  const source = () => sql.exec(`SELECT e.user_text,e.card_status FROM evidence e JOIN material_source s
      ON s.source_id=e.source_id AND s.matter_id=e.matter_id JOIN message m ON m.message_id=e.source_message_id AND m.matter_id=e.matter_id
    WHERE e.evidence_id=? AND e.matter_id=? AND s.source_id=? AND s.url=? AND m.role='user'`,
    pending.evidenceId, matterId, pending.sourceId, pending.url).toArray()[0]
  const authorized = async () => await stillOpen() && !!source()
  if (!await authorized()) return 'gone'
  const page = await readPage(pending.url, async (url, init) => {
    if (!await authorized()) throw new Error('material_unavailable')
    return fetcher(url, init)
  })
  if (!await stillOpen()) return 'gone'
  return transaction(() => {
    const row = source()
    if (!row) return 'gone'
    if (row.card_status === 'verified') return 'verified'
    const now = Date.now()
    const status = page.ok ? 'available' : page.reason === 'parse_failed' ? 'parse_failed' : 'unavailable'
    sql.exec('UPDATE material_source SET fetch_status=?,retrieved_at=?,updated_at=? WHERE matter_id=? AND source_id=?',
      status, now, now, matterId, pending.sourceId)
    const hit = page.ok && row.user_text ? locateQuote(page.text, String(row.user_text)) : null
    if (page.ok && hit) {
      sql.exec(`UPDATE evidence SET card_status='verified',quote_text=?,quote_location='网页正文',quote_note='读取原文页面后逐字核对',
        updated_at=? WHERE evidence_id=? AND matter_id=?`, page.text.slice(hit.start, hit.end), now, pending.evidenceId, matterId)
    }
    publishMaterials(sql, matterId, missingMaterial(sql, matterId), now)
    return hit ? 'verified' : row.user_text ? 'user_reported' : 'link_only'
  })
}
