// 来源：T10 联调准备（基线 ce012cf）的 sse-inputs.mjs，原样复制，供 AT10 S01–S08 使用。
// AT10 inputs only. No parser, reducer, shared types or application dependencies.
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const q = '01930000-0000-7000-8000-000000000001'
export const messageAt10 = { id: q, role: 'ai', kind: 'intro', text: '', done: false }
const bytes = (s) => new TextEncoder().encode(s)
export function frame(event, eol = '\r\n') {
  return bytes(['id: ' + event.seq, 'event: ' + event.type, 'data: ' + JSON.stringify(event), '', ''].join(eol))
}
function join(...parts) {
  return new Uint8Array(Buffer.concat(parts))
}
function splitIn(input, needle, offset) {
  const start = Buffer.from(input).indexOf(Buffer.from(needle))
  assert.ok(start >= 0)
  const at = start + offset
  return [input.slice(0, at), input.slice(at)]
}
const text = (seq, offset, chunk) => frame({ type: 'text', seq, message: q, offset, chunk })
const a = text(11, 0, '研🚀')
const b = text(12, 3, '好')
const c = frame({ type: 'message', seq: 13, message: { ...messageAt10, text: '研🚀好', done: true } })
const [prefix, suffix] = splitIn(a, '🚀', 2)
export const vectors = {
  utf8: [prefix, suffix, b, c],
  midUtf8EOF: [prefix],
  crlf: splitIn(a, '\r\n\r\n', 3),
  twoInOne: [join(a, b)],
  secondPartial: [join(a, b.slice(0, -2))],
  duplicates: [join(a, a, b, b, c, c)],
  seqGap: [a, c],
  offsetGap: [a, text(12, 4, '好')],
  ping: [bytes(': ping\r\n\r\n')],
  removeField: [frame({ type: 'patch', seq: 11, set: { missingMaterial: null } }, '\n')],
  gone: [frame({ type: 'gone', seq: 11 })],
  workspace: [frame({ type: 'workspace', seq: 21, changed: ['versions'] })],
}
// Feed one supplied chunk per pull, then either close or fail. For the pre-apply
// disconnect, additionally gate the consumer after decoding and before applying.
export function streamOf(chunks, fail = false) {
  let index = 0
  return new ReadableStream({
    pull(controller) {
      if (index < chunks.length) controller.enqueue(chunks[index++])
      else if (fail) controller.error(new TypeError('simulated disconnect'))
      else controller.close()
    },
  }, { highWaterMark: 0 })
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert.equal('研🚀'.length, 3)
  assert.deepEqual(join(...vectors.utf8.slice(0, 2)), a)
  assert.deepEqual([...prefix.slice(-2)], [0xf0, 0x9f])
  assert.deepEqual([...suffix.slice(0, 2)], [0x9a, 0x80])
  assert.deepEqual(join(...vectors.crlf), a)
  assert.deepEqual(vectors.twoInOne[0], join(a, b))
  assert.deepEqual(vectors.secondPartial[0], join(a, b.slice(0, -2)))
  const decoder = new TextDecoder('utf-8', { fatal: true })
  for (const part of vectors.utf8) decoder.decode(part, { stream: true })
  decoder.decode()
  const reader = streamOf(vectors.midUtf8EOF, true).getReader()
  assert.deepEqual((await reader.read()).value, prefix)
  await assert.rejects(reader.read(), TypeError)
  console.log('PASS fixture construction, UTF-8 boundaries and injected disconnect')
}
