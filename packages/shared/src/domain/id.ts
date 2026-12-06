// Node 24, Workers and browsers supply Web Crypto without a runtime dependency.
type CryptoLike = { getRandomValues: (array: Uint8Array) => Uint8Array }

export const UUID_V7_PATTERN = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-7[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}(?![\\s\\S])'

// rand_a 是本生成器的计数器。rand_b 仍随机，保持独立运行时之间的随机性。
let lastTime = -1
let sequence = 0

export function uid(now = Date.now()): string {
  const b = new Uint8Array(16)
  const crypto = (globalThis as unknown as { crypto?: CryptoLike }).crypto
  if (!crypto?.getRandomValues) throw new Error('crypto.getRandomValues unavailable')
  crypto.getRandomValues(b)
  if (now > lastTime) {
    lastTime = now
    sequence = 0
  } else if (sequence === 0xfff) {
    lastTime++
    sequence = 0
  } else {
    sequence++
  }
  let t = lastTime
  for (let i = 5; i >= 0; i--) {
    b[i] = t % 256
    t = Math.floor(t / 256)
  }
  b[6] = (sequence >> 8) | 0x70
  b[7] = sequence & 0xff
  b[8] = (b[8] & 0x3f) | 0x80
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}
