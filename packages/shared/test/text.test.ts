import { describe, expect, test } from 'vitest'
import { appendTextChunk, appendTextChunkOrThrow, utf16Length } from '../src/text'

/**
 * 流式文本拼接（04 §3.2）：text 事件的 offset 是追加前 message.text 的 UTF-16 长度。
 * emoji 占 2、组合字符按码元计，都不是“看起来几个字”。
 */

describe('utf16Length', () => {
  test('按 UTF-16 码元计数', () => {
    expect(utf16Length('')).toBe(0)
    expect(utf16Length('abc')).toBe(3)
    expect(utf16Length('中文')).toBe(2)
    expect(utf16Length('😀')).toBe(2)
    expect(utf16Length('a😀中')).toBe(4)
  })

  test('组合字符算码元，不算字形', () => {
    expect(utf16Length('e\u0301')).toBe(2) // e + 组合重音 U+0301 = 一个字形、两个码元
    expect(utf16Length('\u00e9')).toBe(1) // 预组合 é 只有一个码元
  })
})

describe('appendTextChunk', () => {
  test('offset 等于当前长度时拼接', () => {
    expect(appendTextChunk('', 0, '你好')).toEqual({ ok: true, text: '你好' })
    expect(appendTextChunk('你好', 2, '，世界')).toEqual({ ok: true, text: '你好，世界' })
    expect(appendTextChunk('abc', 3, 'd')).toEqual({ ok: true, text: 'abcd' })
  })

  test('空 chunk 与原文不变', () => {
    expect(appendTextChunk('已有', 2, '')).toEqual({ ok: true, text: '已有' })
    expect(appendTextChunk('', 0, '')).toEqual({ ok: true, text: '' })
    const text = '开头'
    appendTextChunk(text, utf16Length(text), '结尾')
    expect(text).toBe('开头')
  })

  test('emoji 按 UTF-16 长度计：😀 占 2', () => {
    const result = appendTextChunk('我', 1, '😀')
    expect(result).toEqual({ ok: true, text: '我😀' })
    if (!result.ok) return
    expect(utf16Length(result.text)).toBe(3)
    // 按“几个字”的直觉传 2 会被拒绝：expected 是 UTF-16 长度 3
    expect(appendTextChunk(result.text, 2, '中')).toEqual({
      ok: false,
      reason: 'offset_mismatch',
      expected: 3,
      received: 2,
    })
    expect(appendTextChunk(result.text, 3, '中')).toEqual({ ok: true, text: '我😀中' })
  })

  test('组合字符按码元计：e + U+0301 长度 2', () => {
    const text = 'e\u0301'
    expect(appendTextChunk(text, 1, 'x')).toEqual({
      ok: false,
      reason: 'offset_mismatch',
      expected: 2,
      received: 1,
    })
    expect(appendTextChunk(text, 2, 'x')).toEqual({ ok: true, text: 'e\u0301x' })
  })

  test('offset 错位返回 offset_mismatch 与 expected/received', () => {
    expect(appendTextChunk('abc', 0, 'x')).toEqual({
      ok: false,
      reason: 'offset_mismatch',
      expected: 3,
      received: 0,
    })
    expect(appendTextChunk('abc', 4, 'x')).toEqual({
      ok: false,
      reason: 'offset_mismatch',
      expected: 3,
      received: 4,
    })
    expect(appendTextChunk('', 1, 'x')).toEqual({
      ok: false,
      reason: 'offset_mismatch',
      expected: 0,
      received: 1,
    })
  })

  test('非法 offset：负数、浮点、NaN/Infinity、非数字都返回 invalid_offset', () => {
    const invalid = [
      -1,
      -10,
      1.5,
      0.1,
      NaN,
      Infinity,
      -Infinity,
      '2' as unknown as number,
      null as unknown as number,
      undefined as unknown as number,
    ]
    for (const offset of invalid) {
      expect(appendTextChunk('你好', offset, 'x')).toEqual({
        ok: false,
        reason: 'invalid_offset',
      })
    }
    // 与原文本长度无关：空串上的负 offset 也是 invalid_offset
    expect(appendTextChunk('', -1, 'x')).toEqual({ ok: false, reason: 'invalid_offset' })
  })

  test('chunk 可切开代理对：两半拼接后复原 😀', () => {
    const high = '\uD83D'
    const low = '\uDE00'
    expect(utf16Length(high)).toBe(1)
    const first = appendTextChunk('', 0, high)
    expect(first).toEqual({ ok: true, text: high })
    if (!first.ok) return
    const second = appendTextChunk(first.text, 1, low)
    expect(second).toEqual({ ok: true, text: '😀' })
    if (!second.ok) return
    expect(second.text).toBe('😀')
    expect(utf16Length(second.text)).toBe(2)
  })

  test('模拟 text 事件流：逐段拼接得到完整文本，乱序段被拒绝', () => {
    const chunks = ['第一段', '😀', '，第二段', '']
    let text = ''
    for (const chunk of chunks) {
      const result = appendTextChunk(text, utf16Length(text), chunk)
      expect(result.ok).toBe(true)
      if (!result.ok) return
      text = result.text
    }
    expect(text).toBe(chunks.join(''))
    // 迟到/重复的旧 offset 不再匹配，调用方按 04 §3.2 重新订阅
    expect(appendTextChunk(text, 0, '重复段')).toEqual({
      ok: false,
      reason: 'offset_mismatch',
      expected: utf16Length(text),
      received: 0,
    })
  })
})

describe('appendTextChunkOrThrow', () => {
  test('成功返回新文本', () => {
    expect(appendTextChunkOrThrow('ab', 2, 'c')).toBe('abc')
    expect(appendTextChunkOrThrow('', 0, '你好')).toBe('你好')
  })

  test('offset_mismatch 抛 RangeError，消息带 expected/received', () => {
    expect(() => appendTextChunkOrThrow('ab', 1, 'c')).toThrowError(RangeError)
    expect(() => appendTextChunkOrThrow('ab', 1, 'c')).toThrowError(
      'text chunk offset mismatch: expected 2, received 1',
    )
  })

  test('invalid_offset 抛 RangeError，消息带收到的值', () => {
    expect(() => appendTextChunkOrThrow('ab', -1, 'c')).toThrowError(RangeError)
    expect(() => appendTextChunkOrThrow('ab', 1.5, 'c')).toThrowError(
      'invalid text chunk offset: 1.5',
    )
  })
})
