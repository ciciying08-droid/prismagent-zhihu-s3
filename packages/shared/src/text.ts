// 流式文本拼接（04 §3.2 text 事件：offset 是追加前 message.text 的 UTF-16 长度）。
//
// 事件可能丢段或乱序：只有 offset 恰好等于当前长度时才拼接；否则返回 offset_mismatch，
// 由调用方重新订阅（04 §3.2）。offset 不是非负整数时返回 invalid_offset，
// 与“缺段”区分开，便于决定重订还是丢弃坏事件。

/** UTF-16 长度，即 JS 字符串的 length：emoji 等代理对按 2 计，组合字符按码元数计。 */
export function utf16Length(text: string): number {
  return text.length
}

export type AppendTextChunkResult =
  | { readonly ok: true; readonly text: string }
  | {
      readonly ok: false
      readonly reason: 'offset_mismatch'
      readonly expected: number
      readonly received: number
    }
  | { readonly ok: false; readonly reason: 'invalid_offset' }

/**
 * 在 offset 处追加一个 chunk。offset 必须等于 text 的 UTF-16 长度；
 * 允许 chunk 切开代理对（跨事件的两半在拼接后重新组成一个字符）。
 */
export function appendTextChunk(
  text: string,
  offset: number,
  chunk: string,
): AppendTextChunkResult {
  if (!Number.isInteger(offset) || offset < 0) {
    return { ok: false, reason: 'invalid_offset' }
  }
  const expected = utf16Length(text)
  if (offset !== expected) {
    return { ok: false, reason: 'offset_mismatch', expected, received: offset }
  }
  return { ok: true, text: text + chunk }
}

/** 同 appendTextChunk，但失败时抛 RangeError（消息里带 expected / received）。 */
export function appendTextChunkOrThrow(text: string, offset: number, chunk: string): string {
  const result = appendTextChunk(text, offset, chunk)
  if (result.ok) return result.text
  if (result.reason === 'invalid_offset') {
    throw new RangeError(`invalid text chunk offset: ${String(offset)}`)
  }
  throw new RangeError(
    `text chunk offset mismatch: expected ${result.expected}, received ${result.received}`,
  )
}
