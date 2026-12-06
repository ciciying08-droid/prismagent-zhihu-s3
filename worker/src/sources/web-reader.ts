// T07 网页读取（02 §1.1「网页读取与逐字核对」、API-17）。
// 只做读：页面正文只在本次核对的内存中存在，不落库，不进系统指令。

export type ReadResult =
  | { ok: true; text: string; finalUrl: string }
  | { ok: false; reason: 'blocked_url' | 'unavailable' | 'parse_failed' }

export const READER_LIMITS = { maxRedirects: 3, timeoutMs: 8000, maxBytes: 1_048_576 } as const
const ALLOWED_TYPES = ['text/html', 'text/plain']
const TEXT_TAGS = 'article,main,p,li,h1,h2,h3,h4,h5,h6,blockquote'
const SKIP_TAGS = 'script,style,nav,footer'

/** 只接受 http/https、端口 80/443；拒绝本机、私网、链路本地和带账号的地址（防 SSRF）。 */
export function allowedUrl(raw: string): URL | null {
  let url: URL
  try { url = new URL(raw) } catch { return null }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (url.username || url.password) return null
  const port = url.port || (url.protocol === 'https:' ? '443' : '80')
  if (port !== '80' && port !== '443') return null
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!host.includes('.') || /(?:^|\.)(?:localhost|local|internal|home\.arpa)$/u.test(host)) return null
  if (host.includes(':')) return null // IPv6 字面量一律拒绝
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])]
    if (a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || (b === 0 && (v4[3] === '0' || v4[3] === '2')) || (b === 88 && v4[3] === '99'))) ||
      (a === 198 && b === 51 && v4[3] === '100') || (a === 203 && b === 0 && v4[3] === '113') || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) ||
      a >= 224) return null
  } else if (/^\d+$/.test(host) || /^0x/i.test(host)) return null // 整数或十六进制形式的 IP
  return url
}

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>

/** 读取并抽取正文；每一跳重定向都重新做地址检查。 */
export async function readPage(raw: string, fetcher: Fetcher = fetch): Promise<ReadResult> {
  const first = allowedUrl(raw)
  if (!first) return { ok: false, reason: 'blocked_url' }
  let url: URL = first
  const deadline = AbortSignal.timeout(READER_LIMITS.timeoutMs)
  try {
    for (let hop = 0; hop <= READER_LIMITS.maxRedirects; hop++) {
      const response = await fetcher(url.toString(), { method: 'GET', redirect: 'manual', signal: deadline, headers: { accept: 'text/html,text/plain' } })
      if (response.status >= 300 && response.status < 400) {
        const next = response.headers.get('location')
        await response.body?.cancel()
        const target: URL | null = next ? allowedUrl(new URL(next, url).toString()) : null
        if (!target) return { ok: false, reason: 'blocked_url' }
        url = target
        continue
      }
      if (!response.ok) { await response.body?.cancel(); return { ok: false, reason: 'unavailable' } }
      const type = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
      if (!ALLOWED_TYPES.includes(type)) { await response.body?.cancel(); return { ok: false, reason: 'unavailable' } }
      const body = await readCapped(response, READER_LIMITS.maxBytes)
      const text = type === 'text/plain' ? body : await extractText(body)
      return text.trim() ? { ok: true, text, finalUrl: url.toString() } : { ok: false, reason: 'parse_failed' }
    }
    return { ok: false, reason: 'blocked_url' }
  } catch {
    return { ok: false, reason: 'unavailable' }
  }
}

export async function readCapped(response: Response, limit: number): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    if (Number(response.headers.get('content-length')) > limit) throw new Error('source_too_large')
    while (true) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > limit) throw new Error('source_too_large')
      chunks.push(part.value)
    }
  } finally {
    await reader.cancel()
    reader.releaseLock()
  }
  const joined = new Uint8Array(size)
  let at = 0
  for (const chunk of chunks) { joined.set(chunk, at); at += chunk.length }
  return new TextDecoder().decode(joined)
}

/** 使用文档的文字回调只取一次文本，跨行内标签的原句仍可逐字核对。 */
export async function extractText(html: string): Promise<string> {
  const parts: string[] = []
  let bodyDepth = 0
  let skipDepth = 0
  const rewriter = new HTMLRewriter()
    .on(SKIP_TAGS, { element(element) {
      skipDepth++
      parts.push('\n')
      element.onEndTag(() => { skipDepth-- })
    } })
    .on(TEXT_TAGS, { element(element) {
      bodyDepth++
      parts.push('\n')
      element.onEndTag(() => { bodyDepth--; parts.push('\n') })
    } })
    .onDocument({ text(chunk) { if (bodyDepth > 0 && skipDepth === 0) parts.push(chunk.text) } })
  await rewriter.transform(new Response(html, { headers: { 'content-type': 'text/html' } })).text()
  const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' }
  return parts.join('').replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[0-9a-f]+);/gi, (raw, name: string) => {
    if (!name.startsWith('#')) return entities[name] ?? raw
    const value = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1))
    return value > 0 && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff) ? String.fromCodePoint(value) : raw
  }).replace(/\n\s*\n+/g, '\n').trim()
}
