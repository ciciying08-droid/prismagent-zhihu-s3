// T03 增量解析（02 §3.3）。工具参数分片（toolcall_delta）与 JSON 正文分片（content delta）都是同一种
// JSON 文本，用同一个解析器：只关心两件事。
//   1. 被监视的字符串字段的新增部分（A1 `next_question.title`、A5 `text`）；
//   2. 被监视的数组的每个元素一旦完整就给出（A3 `nodes[]`）。
// 最终整体仍要交给 pi-schema 校验器与业务校验（02 §3.2），这里不做结构判断。

export interface StreamWatch {
  /** 如 `next_question.title`、`text`。对象键用点连接，数组层级写成 `[]`。 */
  strings?: readonly string[]
  /** 如 `nodes`：其元素完整时发出一次事件。 */
  arrays?: readonly string[]
}

export type StreamEvent =
  | { type: 'string_delta'; path: string; delta: string }
  | { type: 'element'; path: string; index: number; value: unknown }

export class StreamJsonError extends Error {
  constructor(reason: string) {
    super(`stream_json_${reason}`)
    this.name = 'StreamJsonError'
  }
}

interface ObjectFrame {
  kind: 'object'
  expect: 'key_or_end' | 'key' | 'colon' | 'value' | 'comma_or_end'
  key: string
  path: string
  /** 子值开始于哪个绝对位置，只在父数组被监视时使用。 */
  pending?: { start: number; index: number }
}

interface ArrayFrame {
  kind: 'array'
  expect: 'value_or_end' | 'value' | 'comma_or_end'
  index: number
  path: string
  watched: boolean
  pending?: { start: number; index: number }
}

type Frame = ObjectFrame | ArrayFrame

interface StringState {
  isKey: boolean
  /** 被监视的字符串路径；否则为 null。 */
  watchedPath: string | null
  text: string
  esc: '' | '\\' | 'u'
  hex: string
}

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t',
}

const isWhitespace = (c: string): boolean => c === ' ' || c === '\n' || c === '\r' || c === '\t'
const isHighSurrogate = (unit: string): boolean => unit >= '\ud800' && unit <= '\udbff'

export class IncrementalJson {
  readonly #strings: ReadonlySet<string>
  readonly #arrays: ReadonlySet<string>
  #buffer = ''
  #stack: Frame[] = []
  #string: StringState | null = null
  #primitiveStart = -1
  #rootDone = false
  #rootStarted = false
  /** 一个分片结尾的高代理项先扣住，等低代理项到了再一起发，避免把一个字符拆到两个事件。 */
  #carry = ''

  constructor(watch: StreamWatch = {}) {
    this.#strings = new Set(watch.strings ?? [])
    this.#arrays = new Set(watch.arrays ?? [])
  }

  get text(): string { return this.#buffer }

  feed(chunk: string): StreamEvent[] {
    const events: StreamEvent[] = []
    let delta = ''
    let deltaPath = ''
    const flushDelta = (final: boolean): void => {
      if (delta === '' && this.#carry === '') return
      let out = this.#carry + delta
      this.#carry = ''
      if (!final && out !== '' && isHighSurrogate(out[out.length - 1])) {
        this.#carry = out[out.length - 1]
        out = out.slice(0, -1)
      }
      if (out !== '') events.push({ type: 'string_delta', path: deltaPath, delta: out })
      delta = ''
    }

    for (const c of chunk) {
      const at = this.#buffer.length
      this.#buffer += c
      const string = this.#string
      if (string) {
        const decoded = this.#stringChar(string, c)
        if (decoded === null) {
          // 字符串结束
          if (string.watchedPath !== null) { deltaPath = string.watchedPath; flushDelta(true) }
          this.#string = null
          this.#finishString(string, at + 1, events)
        } else if (decoded !== '' && string.watchedPath !== null) {
          deltaPath = string.watchedPath
          delta += decoded
        }
        continue
      }
      this.#structuralChar(c, at, events)
    }
    flushDelta(false)
    return events
  }

  /** 全部输入结束后调用：JSON 必须完整，返回解析结果。 */
  end(): unknown {
    if (this.#primitiveStart >= 0) this.#finishPrimitive(this.#buffer.length, [])
    if (!this.#rootDone) throw new StreamJsonError('incomplete')
    return JSON.parse(this.#buffer)
  }

  // ---- 字符串内部 ----

  /** 返回新增的解码文本；字符串结束返回 null。 */
  #stringChar(state: StringState, c: string): string | null {
    if (state.esc === '') {
      if (c === '\\') { state.esc = '\\'; return '' }
      if (c === '"') return null
      if (c < ' ') throw new StreamJsonError('control_char_in_string')
      if (state.isKey) state.text += c
      return c
    }
    if (state.esc === '\\') {
      if (c === 'u') { state.esc = 'u'; state.hex = ''; return '' }
      const simple = SIMPLE_ESCAPES[c]
      if (simple === undefined) throw new StreamJsonError('bad_escape')
      state.esc = ''
      if (state.isKey) state.text += simple
      return simple
    }
    if (!/[0-9a-fA-F]/.test(c)) throw new StreamJsonError('bad_unicode_escape')
    state.hex += c
    if (state.hex.length < 4) return ''
    const unit = String.fromCharCode(parseInt(state.hex, 16))
    state.esc = ''
    if (state.isKey) state.text += unit
    return unit
  }

  #finishString(state: StringState, end: number, events: StreamEvent[]): void {
    if (state.isKey) {
      const frame = this.#top() as ObjectFrame
      frame.key = state.text
      frame.expect = 'colon'
      return
    }
    this.#completeValue(end, events)
  }

  // ---- 结构字符 ----

  #top(): Frame | undefined { return this.#stack[this.#stack.length - 1] }

  /** 即将开始的值的路径：对象键用点连接，数组层级写成 `[]`。 */
  #valuePath(): string {
    const top = this.#top()
    if (!top) return ''
    return top.kind === 'object' ? (top.path === '' ? top.key : `${top.path}.${top.key}`) : `${top.path}[]`
  }

  #structuralChar(c: string, at: number, events: StreamEvent[]): void {
    if (this.#primitiveStart >= 0) {
      if (c === ',' || c === ']' || c === '}' || isWhitespace(c)) this.#finishPrimitive(at, events)
      else return
    }
    if (isWhitespace(c)) return

    const top = this.#top()
    if (!top) {
      if (this.#rootDone) throw new StreamJsonError('trailing_data')
      this.#rootStarted = true
      this.#startValue(c, at)
      return
    }

    if (top.kind === 'object') {
      if (top.expect === 'key_or_end' && c === '}') return this.#closeContainer(at + 1, events)
      if (top.expect === 'key_or_end' || top.expect === 'key') {
        if (c !== '"') throw new StreamJsonError('expected_key')
        this.#string = { isKey: true, watchedPath: null, text: '', esc: '', hex: '' }
        return
      }
      if (top.expect === 'colon') {
        if (c !== ':') throw new StreamJsonError('expected_colon')
        top.expect = 'value'
        return
      }
      if (top.expect === 'value') return this.#startValue(c, at)
      // comma_or_end
      if (c === ',') { top.expect = 'key'; return }
      if (c === '}') return this.#closeContainer(at + 1, events)
      throw new StreamJsonError('expected_comma_or_end')
    }

    if (top.expect === 'value_or_end' && c === ']') return this.#closeContainer(at + 1, events)
    if (top.expect === 'value_or_end' || top.expect === 'value') return this.#startValue(c, at)
    // comma_or_end
    if (c === ',') { top.expect = 'value'; return }
    if (c === ']') return this.#closeContainer(at + 1, events)
    throw new StreamJsonError('expected_comma_or_end')
  }

  #startValue(c: string, at: number): void {
    const top = this.#top()
    const path = this.#valuePath()
    if (top?.kind === 'array' && top.watched) top.pending = { start: at, index: top.index }

    if (c === '"') {
      this.#string = { isKey: false, watchedPath: this.#strings.has(path) ? path : null, text: '', esc: '', hex: '' }
    } else if (c === '{') {
      this.#stack.push({ kind: 'object', expect: 'key_or_end', key: '', path })
    } else if (c === '[') {
      this.#stack.push({ kind: 'array', expect: 'value_or_end', index: 0, path, watched: this.#arrays.has(path) })
    } else if (c === '-' || (c >= '0' && c <= '9') || c === 't' || c === 'f' || c === 'n') {
      this.#primitiveStart = at
    } else {
      throw new StreamJsonError('unexpected_char')
    }
  }

  #finishPrimitive(end: number, events: StreamEvent[]): void {
    const start = this.#primitiveStart
    this.#primitiveStart = -1
    JSON.parse(this.#buffer.slice(start, end)) // 非法字面量在此抛出
    this.#completeValue(end, events)
  }

  #closeContainer(end: number, events: StreamEvent[]): void {
    this.#stack.pop()
    this.#completeValue(end, events)
  }

  /** 一个值完整了：必要时发出数组元素事件，并把父级推进到“逗号或结束”。 */
  #completeValue(end: number, events: StreamEvent[]): void {
    const parent = this.#top()
    if (!parent) { this.#rootDone = this.#rootStarted; return }
    if (parent.kind === 'array') {
      if (parent.pending) {
        const { start, index } = parent.pending
        parent.pending = undefined
        events.push({ type: 'element', path: parent.path, index, value: JSON.parse(this.#buffer.slice(start, end)) })
      }
      parent.index += 1
    }
    parent.expect = 'comma_or_end'
  }
}
