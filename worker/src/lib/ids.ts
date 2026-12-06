/** UUIDv7（时间有序），Worker 与 DO 都可直接用 Web Crypto。 */
export function uuidv7(now = Date.now()): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  let value = BigInt(now)
  for (let index = 5; index >= 0; index--) {
    bytes[index] = Number(value & 0xffn)
    value >>= 8n
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function isRequestId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 8 && value.length <= 64
}

/** 从 UUIDv7 前 48 位读取毫秒时间；不是 UUIDv7 时返回 null。 */
export function uuidv7Time(value: string): number | null {
  const hex = value.replaceAll('-', '')
  if (hex.length !== 32 || !/^[0-9a-f]{32}$/i.test(hex)) return null
  if (hex[12] !== '7') return null
  const millis = Number.parseInt(hex.slice(0, 12), 16)
  return Number.isSafeInteger(millis) ? millis : null
}
