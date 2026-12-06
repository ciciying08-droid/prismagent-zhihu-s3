// T-CHAT 验收（ENG-05）：按钮规则与 A1.chat（ask_user）契约。
import { describe, expect, it } from 'vitest'
import { canGenerateBoard, hasCurrentBoard } from '../src/domain/rules.ts'
import { A1_CHAT_TOOL, validateA1Chat } from '../src/schemas/tools.ts'

describe('T-CHAT 生成剖面按钮', () => {
  const known = { topic: '选方向', routes: '产品 / 运营' }
  const base = { profiles: [], known }
  const route = { id: 'r1', label: '产品', origin: 'user', status: 'accepted', lean: false, inLab: false, revision: 1 } as const
  const topicBasis = { revision: 2, needsReframe: true, boardBasedOnOldTopic: false, labBasedOnOldTopic: false }
  it('线上只用分数和当前题已认可的路线', () => {
    expect(canGenerateBoard({ ...base, known: {}, understanding: 60, routeLedger: [route] })).toBe(true)
    expect(canGenerateBoard({ ...base, understanding: 59, routeLedger: [route] })).toBe(false)
    expect(canGenerateBoard({ ...base, understanding: 95, routeLedger: [] })).toBe(false)
    expect(canGenerateBoard({ ...base, understanding: 95, routeLedger: [{ ...route, status: 'candidate' }] })).toBe(false)
    expect(canGenerateBoard({ ...base, understanding: 95, routeLedger: [{ ...route, basedOnOldTopic: true }] })).toBe(false)
    expect(canGenerateBoard({ ...base, understanding: 95, routeLedger: [route], topicBasis })).toBe(false)
  })
  it('旧离线事项使用已确认的路线笔记', () => {
    expect(canGenerateBoard({ ...base, understanding: 60 })).toBe(true)
    expect(canGenerateBoard(base)).toBe(false)
    expect(canGenerateBoard({ ...base, known: { routes: '  ' }, understanding: 95 })).toBe(false)
    expect(canGenerateBoard({ ...base, understanding: 95, knownNotes: { routes: { status: 'unsure' } } })).toBe(false)
    expect(canGenerateBoard({ ...base, understanding: 95, knownNotes: { routes: { status: 'none' } } })).toBe(false)
  })
  it('线上对话生成中没有当前题的剖面可返回', () => {
    const working = { cursor: 0, generating: true }
    expect(hasCurrentBoard({ ...working, routeLedger: [route] })).toBe(false)
    expect(hasCurrentBoard({ ...working, routeLedger: [route], generation: { A2: 'running' } })).toBe(true)
    expect(hasCurrentBoard(working)).toBe(true)
  })
})

describe('T-CHAT A1.chat 契约（ask_user 工具参数）', () => {
  const output = {
    understanding: 40, understanding_reason: '已说明两条路。', reflection: '我听到的是你在产品和运营之间犹豫。',
    next_question: { slot: 'reason', title: '你说的“不对劲”主要来自哪件具体的事？', why: '弄清顾虑的来源。', options: [], multi: false },
    notes: [{ slot: 'limit', value: '没有具体担心', source_message_id: 'm1', status: 'none' }],
    ledger_ops: [], utterance_kind: 'answer', correction: { condition_id: '', value: -1, quote: '' },
    pending_change: { from_reason_id: '', to_text: '', quote: '' }, search_queries: [],
  }
  it('工具名为 ask_user、严格模式，先判断后提问', () => {
    expect(A1_CHAT_TOOL).toMatchObject({ name: 'ask_user', strict: true })
    const keys = Object.keys((A1_CHAT_TOOL.parameters as { properties: object }).properties)
    expect(keys.indexOf('understanding')).toBeLessThan(keys.indexOf('next_question'))
    expect(keys).not.toContain('enough')
    expect(keys).not.toContain('claim')
    expect(keys).not.toContain('route_candidates')
  })
  it('题目必须提供用于防止重复追问的 slot', () => {
    expect(validateA1Chat(output).ok).toBe(true)
    expect(validateA1Chat({ ...output, notes: [{ ...output.notes[0], status: 'unsure' }] }).ok).toBe(true)
    expect(validateA1Chat({ ...output, notes: [{ ...output.notes[0], status: 'maybe' }] }).ok).toBe(false)
    const { slot: _, ...legacyQuestion } = output.next_question
    expect(validateA1Chat({ ...output, next_question: legacyQuestion }).ok).toBe(false)
  })
})
