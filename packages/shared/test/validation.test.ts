import { compile } from '@earendil-works/pi-schema'
import { describe, expect, test } from 'vitest'
import {
  CommandRequestSchema,
  checkCommandRequest,
  validateCommandRequest,
  type CommandRequestInput,
} from '../src/validation'

/**
 * 请求信封校验（04 §1.2、§1.4）。
 * 只锁协议层：requestId / expectedRevision / matterId / command.type 与“顶层 closed、command open”。
 * 命令参数本身不在这里校验，由第二阶段各命令 schema 负责。
 */

const envelopeValidator = compile(CommandRequestSchema)
const validEnvelope = {
  requestId: '0193f1c2-0000-7000-8000-000000000000',
  expectedRevision: 3,
  matterId: '0193f1c2-0000-7000-8000-000000000001',
  command: { type: 'clue', id: 'node-1', op: 'edit', text: '改过的节点文字' },
}

/** 只取 { path, keyword }：message 文案不属于本模块契约，位置和关键字才是。 */
function errorAt(value: unknown): { path: string; keyword: string }[] {
  const result = envelopeValidator.validate(value)
  expect(result.ok).toBe(false)
  return result.ok ? [] : result.errors.map(({ path, keyword }) => ({ path, keyword }))
}

describe('CommandRequestSchema 信封', () => {
  test('合法信封通过，validate 不拷贝、不改值', () => {
    expect(checkCommandRequest(validEnvelope)).toBe(true)
    const result = validateCommandRequest(validEnvelope)
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.value).toBe(validEnvelope)
    expect(checkCommandRequest({ requestId: validEnvelope.requestId, command: {type:'start', topic:'选题', scenario:'research'} })).toBe(true)
  })

  test('schema 形状：顶层 closed，command open，字段约束固定', () => {
    const schema = JSON.parse(JSON.stringify(CommandRequestSchema))
    expect(schema).toMatchObject({
      type: 'object',
      required: ['requestId', 'command'],
      additionalProperties: false,
    })
    expect(schema.properties.requestId).toMatchObject({ type: 'string', minLength: 8, maxLength: 64, pattern: expect.any(String) })
    expect(schema.properties.expectedRevision).toEqual({ type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
    expect(schema.properties.matterId).toEqual({ type: 'string' })
    expect(schema.properties.command).toEqual({
      type: 'object',
      properties: { type: { type: 'string' } },
      required: ['type'],
    })
    // open: true 的写法是不写 additionalProperties（JSON Schema 默认放行）
    expect(schema.properties.command.additionalProperties).toBeUndefined()
  })

  test('缺 requestId：错误形状为 pi-schema 的 { path, keyword, message }', () => {
    const result = validateCommandRequest({ command: { type: 'start' } })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors).toContainEqual({
      path: '/requestId',
      keyword: 'required',
      message: 'missing',
    })
    expect(errorAt({ command: { type: 'start' } })).toEqual([
      { path: '/requestId', keyword: 'required' },
    ])
  })

  test('requestId 长度及 UUIDv7 格式', () => {
    expect(errorAt({ requestId: '1'.repeat(7), command: { type: 'start' } })).toContainEqual({
      path: '/requestId', keyword: 'minLength',
    })
    expect(errorAt({ requestId: 'a'.repeat(65), command: { type: 'start' } })).toContainEqual({
      path: '/requestId', keyword: 'maxLength',
    })
    for (const requestId of ['1'.repeat(8), 'a'.repeat(64)]) {
      expect(errorAt({ requestId, command: { type: 'start' } })).toEqual([
        { path: '/requestId', keyword: 'pattern' },
      ])
    }
  })

  test('command.type 必填，路径 /command/type', () => {
    expect(errorAt({ requestId: validEnvelope.requestId, command: {} })).toEqual([
      { path: '/command/type', keyword: 'required' },
    ])
    expect(errorAt({ requestId: validEnvelope.requestId, command: { type: 7 } })).toEqual([
      { path: '/command/type', keyword: 'type' },
    ])
    expect(errorAt({ requestId: validEnvelope.requestId })).toEqual([{ path: '/command', keyword: 'required' }])
  })

  test('command 不是对象时拒绝在 /command', () => {
    for (const command of [null, [], 'clue', 42, true]) {
      expect(errorAt({ requestId: validEnvelope.requestId, command })).toEqual([
        { path: '/command', keyword: 'type' },
      ])
    }
  })

  test('顶层多未知字段时逐个拒绝（closed）', () => {
    expect(errorAt({ ...validEnvelope, extra: 1 })).toEqual([
      { path: '/extra', keyword: 'additionalProperties' },
    ])
    const errors = errorAt({ ...validEnvelope, extra: 1, another: 2 })
    expect(errors).toHaveLength(2)
    expect(errors).toContainEqual({ path: '/extra', keyword: 'additionalProperties' })
    expect(errors).toContainEqual({ path: '/another', keyword: 'additionalProperties' })
  })

  test('expectedRevision 必须是整数且 ≥ 0', () => {
    const envelope = (expectedRevision: unknown) => ({
      requestId: validEnvelope.requestId,
      expectedRevision,
      command: { type: 'clue' },
    })
    expect(errorAt(envelope(-1))).toEqual([{ path: '/expectedRevision', keyword: 'minimum' }])
    for (const value of [1.5, NaN, Infinity, '3', null, true]) {
      expect(errorAt(envelope(value))).toEqual([{ path: '/expectedRevision', keyword: 'type' }])
    }
    expect(envelopeValidator.check(envelope(0))).toBe(true)
    expect(envelopeValidator.check(envelope(42))).toBe(true)
  })

  test('matterId 可选，但出现时必须是字符串', () => {
    expect(errorAt({ requestId: validEnvelope.requestId, command: { type: 'start' }, matterId: 1 })).toEqual([
      { path: '/matterId', keyword: 'type' },
    ])
    expect(
      envelopeValidator.check({
        requestId: validEnvelope.requestId,
        matterId: '0193f1c2-0000-7000-8000-000000000001',
        command: { type: 'start' },
      }),
    ).toBe(true)
  })

  test('command 内部任意字段放行（open），嵌套参数也通过', () => {
    const command = {
      type: 'start',
      topic: '要不要换工作',
      scenario: 'career',
      selectedProfileIds: ['p1', 'p2'],
      nested: { list: [1, '二', true, null], inner: { a: 1 } },
    }
    expect(envelopeValidator.check({ requestId: validEnvelope.requestId, command })).toBe(true)
    expect(checkCommandRequest({ requestId: validEnvelope.requestId, command })).toBe(false)
  })

  test('一次返回全部错误，不只第一条', () => {
    const errors = errorAt({ requestId: 'short', command: {}, extra: 1 })
    expect(errors).toContainEqual({ path: '/requestId', keyword: 'minLength' })
    expect(errors).toContainEqual({ path: '/command/type', keyword: 'required' })
    expect(errors).toContainEqual({ path: '/extra', keyword: 'additionalProperties' })
  })

  test('非对象请求整体拒绝，路径为空字符串', () => {
    for (const value of [null, [], 'start', 42, true, undefined]) {
      expect(errorAt(value)).toEqual([{ path: '', keyword: 'type' }])
    }
  })

  test('checkCommandRequest 的类型收窄得到 CommandRequestInput', () => {
    const value: unknown = validEnvelope
    if (!checkCommandRequest(value)) throw new Error('合法信封应通过校验')
    const typed: CommandRequestInput = value
    expect(typed.requestId).toBe(validEnvelope.requestId)
    expect(typed.expectedRevision).toBe(3)
    expect(typed.command.type).toBe('clue')
  })
})
