// Frame boundaries can fall inside a word or a JSON value. Only release complete phrases.
const sentenceEnd = /[。！？；\n\r]/u
const containsHan = /\p{Script=Han}/u
const technical = /[\p{Script=Latin}_@#$={}\[\]\\<>≤≥]|不超过\s*\d+\s*[字字符]|\d+\s*[字字符](?:以内|以下|上限)|字数|提示词|系统指令|字段|工具(?:调用|名|参数)|清单编号|结构化输出/u
const closing = new Map([['[',']'],['{','}']])
const quotedEnds = new Map([['「','」'],['『','』'],['“','”']])

export class ThinkingDisplay {
  private phrase = ''
  private brackets: string[] = []
  private code = false
  private quoted = false
  private escape = false
  private tooLong = false
  private quoteEnd: string | undefined

  push(text: string): string {
    let visible = ''
    for (const char of text) {
      if (this.brackets.length) {
        this.skipStructure(char)
        continue
      }
      if (char === '`') {
        this.code = !this.code
        this.phrase += ' '
        continue
      }
      if (this.code) continue
      const end = closing.get(char)
      if (end) {
        this.brackets.push(end)
        this.phrase += ' '
        continue
      }
      if (this.phrase.length < 1000) this.phrase += char
      else this.tooLong = true
      if (this.quoteEnd === char) this.quoteEnd = undefined
      else this.quoteEnd ??= quotedEnds.get(char)
      if (char === '\n' || char === '\r' || !this.quoteEnd && sentenceEnd.test(char)) visible += this.release()
    }
    return visible
  }

  finish(): string {
    return this.brackets.length || this.code ? '' : this.release()
  }

  private skipStructure(char: string) {
    if (this.quoted) {
      if (this.escape) this.escape = false
      else if (char === '\\') this.escape = true
      else if (char === '"') this.quoted = false
    } else if (char === '"') this.quoted = true
    else if (char === this.brackets.at(-1)) this.brackets.pop()
    else {
      const end = closing.get(char)
      if (end) this.brackets.push(end)
    }
  }

  private release() {
    const phrase = this.phrase.trim()
    const safe = !this.tooLong && containsHan.test(phrase) && !technical.test(phrase) &&
      !/^["']|^.{1,12}[:：]\s*["']/u.test(phrase)
    this.phrase = ''
    this.tooLong = false
    this.quoteEnd = undefined
    return safe ? phrase + '\n' : ''
  }
}
