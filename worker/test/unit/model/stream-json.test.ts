import { validateToolOutput } from '@prism/shared'
import { describe, expect, it } from 'vitest'
import { IncrementalJson, StreamJsonError, type StreamEvent } from '../../../src/ai/stream-json'

/** 把文本按给定长度序列切成分片，用来模拟工具参数分片或 JSON 正文分片。 */
function slices(text: string, sizes: number[]): string[] {
  const out: string[] = []
  let at = 0
  for (let i = 0; at < text.length; i++) {
    const size = sizes[i % sizes.length]
    out.push(text.slice(at, at + size))
    at += size
  }
  return out
}

function run(text: string, sizes: number[], watch: ConstructorParameters<typeof IncrementalJson>[0]) {
  const parser = new IncrementalJson(watch)
  const events: StreamEvent[] = []
  for (const piece of slices(text, sizes)) events.push(...parser.feed(piece))
  return { events, value: parser.end() }
}

const node = (text: string) => ({
  kind: 'cause', depth: 'surface', layer_hint: 'claim', text, quote: '原话', reason_id: '',
  depends_on_condition: { condition_id:'',effects:[],label: '', values: [] }, material_ids: [], basis_ids: [], how_to_verify: '',
})
const A3_VALUE = { nodes: [node('第一个节点 😀 含 "引号" 与 \\ 反斜杠'), node('第二个节点\n换行'), node('第三个')] }
const A5_VALUE = {
  text: '一句话。',
  uncertainty: { basis: '依据', cannot_judge: '无法判断', how_to_verify: '核实' },
  cited_ids: [],
  history_hint: false,
}

describe('IncrementalJson', () => {
  const sizeSets = [[1], [2], [3, 1], [7], [5, 2, 9], [1000]]

  it('A3 nodes[]：任意分片下，每个元素在完整时恰好发出一次，且与整体一致', () => {
    const text = JSON.stringify(A3_VALUE)
    for (const sizes of sizeSets) {
      const { events, value } = run(text, sizes, { arrays: ['nodes'] })
      const elements = events.filter(event => event.type === 'element')
      expect(elements.map(event => (event as { value: unknown }).value)).toEqual(A3_VALUE.nodes)
      expect(elements.map(event => (event as { index: number }).index)).toEqual([0, 1, 2])
      expect(value).toEqual(A3_VALUE)
    }
  })

  it('元素只在其结束之后发出，不提前', () => {
    const text = JSON.stringify(A3_VALUE)
    const firstEnd = text.indexOf('}', text.indexOf('第一个节点')) // 第一个元素里 depends_on_condition 的 } 之后才是元素结束
    const parser = new IncrementalJson({ arrays: ['nodes'] })
    const before = parser.feed(text.slice(0, firstEnd + 1))
    expect(before.filter(event => event.type === 'element')).toHaveLength(0)
    const rest = parser.feed(text.slice(firstEnd + 1))
    expect(rest.filter(event => event.type === 'element').length).toBeGreaterThan(0)
  })

  it('A5 text：增量拼接等于最终字符串，含转义与代理对', () => {
    const value = { ...A5_VALUE, text: '第一句 😀 "引" \\ 末\n尾。\u0001' }
    const text = JSON.stringify(value)
    for (const sizes of sizeSets) {
      const { events, value: parsed } = run(text, sizes, { strings: ['text'] })
      const deltas = events.filter(event => event.type === 'string_delta') as { path: string; delta: string }[]
      expect(deltas.every(delta => delta.path === 'text')).toBe(true)
      expect(deltas.map(delta => delta.delta).join('')).toBe(value.text)
      expect(parsed).toEqual(value)
    }
  })

  it('不会把一个代理对拆到两个事件里', () => {
    const value = { text: 'ab😀cd' }
    const text = JSON.stringify(value)
    const cut = text.indexOf('😀') + 1 // 切在代理对中间
    const parser = new IncrementalJson({ strings: ['text'] })
    const events = [...parser.feed(text.slice(0, cut)), ...parser.feed(text.slice(cut))]
    for (const event of events) {
      if (event.type !== 'string_delta') continue
      expect(event.delta).not.toMatch(/[\ud800-\udbff]$/)
      expect(event.delta).not.toMatch(/^[\udc00-\udfff]/)
    }
    expect(events.map(event => (event as { delta: string }).delta).join('')).toBe('ab😀cd')
  })

  it('A1 next_question.title：只监视指定路径，其它字符串字段不发增量', () => {
    const value = { next_question: { title: '问什么？', why: '因为', options: [{ text: '甲', alone: false }] }, note: '不监视' }
    const { events } = run(JSON.stringify(value), [3], { strings: ['next_question.title'] })
    const deltas = events.filter(event => event.type === 'string_delta') as { path: string; delta: string }[]
    expect(deltas.map(delta => delta.delta).join('')).toBe('问什么？')
    expect(new Set(deltas.map(delta => delta.path))).toEqual(new Set(['next_question.title']))
  })

  it('unicode 转义序列被分片切开也能解码', () => {
    const text = '{"text":"\\u4e2d\\u6587\\ud83d\\ude00"}'
    const { events } = run(text, [1], { strings: ['text'] })
    expect(events.map(event => (event as { delta: string }).delta).join('')).toBe('中文😀')
  })

  it('工具参数分片与 JSON 正文分片拼接后，用同一 Schema 校验结果一致', () => {
    const valid = JSON.stringify(A5_VALUE)
    const fromToolArgs = run(valid, [4], {}).value
    const fromContent = run(valid, [11], {}).value
    expect(validateToolOutput('A5', fromToolArgs)).toEqual(validateToolOutput('A5', fromContent))
    expect(validateToolOutput('A5', fromToolArgs).ok).toBe(true)

    const invalid = JSON.stringify({ ...A5_VALUE, history_hint: 'no' })
    expect(validateToolOutput('A5', run(invalid, [4], {}).value).ok).toBe(false)
    expect(validateToolOutput('A5', run(invalid, [11], {}).value).ok).toBe(false)
  })

  it('不完整或非法的 JSON 在 end() 抛出稳定错误', () => {
    const truncated = new IncrementalJson()
    truncated.feed('{"text":"未结束')
    expect(() => truncated.end()).toThrow(StreamJsonError)

    expect(() => new IncrementalJson().feed('{"a":1,}')).toThrow(StreamJsonError)
    expect(() => new IncrementalJson().feed('[1 2]')).toThrow(StreamJsonError)
    expect(() => new IncrementalJson().feed('{"a":1}{')).toThrow(StreamJsonError)
    expect(() => new IncrementalJson().feed('{"a":"\\x"}')).toThrow(StreamJsonError)
  })

  it('根为基本类型、嵌套数组与空容器也能处理', () => {
    expect(run('  42 ', [1], {}).value).toBe(42)
    expect(run('{"a":[],"b":{},"c":[[1,2],[3]]}', [2], { arrays: ['c'] }).events
      .map(event => (event as { value: unknown }).value)).toEqual([[1, 2], [3]])
  })
})
