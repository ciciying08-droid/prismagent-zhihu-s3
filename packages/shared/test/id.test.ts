import { expect, test } from 'vitest'
import { uid, UUID_V7_PATTERN } from '../src/domain/id.ts'

test('共享对象编号编码 UUIDv7 版本、变体和 Unix 毫秒时间', () => {
  const now = 1_767_123_456_789
  const ids = Array.from({ length: 16 }, () => uid(now))
  for (const id of ids) {
    expect(id).toMatch(new RegExp(UUID_V7_PATTERN))
    const [high, low] = id.split('-')
    expect(Number.parseInt(high + low, 16)).toBe(now)
    expect(id).toBe(id.toLowerCase())
  }
  expect(new Set(ids).size).toBe(ids.length)
})

test('固定时间 256 次生成严格递增，回拨后继续递增', () => {
  const now = 1_767_123_457_000
  const ids = Array.from({length:256}, () => uid(now))
  ids.push(uid(now - 1))
  expect(ids).toEqual([...new Set(ids)].sort())
  expect(ids[0].slice(0,13)).toBe(ids.at(-1)!.slice(0,13))
})

test('序列用尽时进到下一逻辑毫秒，仍保留格式和生成顺序', () => {
  const now = 1_767_123_458_000
  const ids = Array.from({length:4097}, () => uid(now))
  expect(ids).toEqual([...new Set(ids)].sort())
  expect(Number.parseInt(ids.at(-1)!.slice(0,13).replace('-',''),16)).toBe(now + 1)
})
