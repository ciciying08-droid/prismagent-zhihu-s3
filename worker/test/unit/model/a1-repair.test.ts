import { expect, it } from 'vitest'
import type { A1 } from '@prism/shared'
import { validateSubmission, type RunSpec } from '../../../src/ai/attempt'
import { sampleOutput } from '../../../src/ai/fake'

const current = '刚才说错了，我只能周末去。'
const earlier = '我原先以为平日也有空。'
const spec: RunSpec = {
  runId: 'repair', kind: 'A1', promptVersion: 'A1.v6', instructions: '', task: '',
  state: { purpose: 'ask_next', utteranceId: 'current', requestedSlot: 'routes' },
  manifest: { messages: ['earlier', 'current'], nodes: [], materials: [], profiles: [], references: [] },
  blocks: [{ tag: 'user_said', id: 'earlier', text: earlier }, { tag: 'user_said', id: 'current', text: current }],
}
const update = { slot: 'limit', value: '只能周末去', quote: '只能周末去' } as const
const base = (): A1 => ({ ...sampleOutput(spec) as A1, slot_updates: [update] })

it.each([
  ['较早的消息', { ...update, quote: earlier }, 'not_verbatim'],
  ['空引文占位', { ...update, quote: '' }, 'missing_field'],
  ['空取值', { ...update, value: ' ' }, 'missing_field'],
] as const)('A1 只丢掉来自%s的清单更新', (_, invalid, code) => {
  const good = base()
  expect(validateSubmission(spec, { ...good, slot_updates: [update, invalid] })).toEqual({
    output: good, dropped: ['slot_updates[1].' + (invalid.value === ' ' ? 'value' : 'quote') + ': ' + code],
  })
})

it.each([['ask_next', 'answer'], ['classify_fact', 'add_clue']] as const)('A1 %s 没有可更正的条件时降为 %s', (purpose, kind) => {
  const good = base()
  const s = { ...spec, state: { ...spec.state as object, purpose } }
  expect(validateSubmission(s, { ...good, utterance_kind: 'fact_correction',
    correction: { condition_id: '', value: 1, quote: current } })).toEqual({
    output: { ...good, utterance_kind: kind }, dropped: ['correction.condition_id: invalid_dependency'],
  })
})

it('A1 保留前 3 条路线候选', () => {
  const good = base()
  const routes = ['甲', '乙', '丙', '丁'].map(text => ({ text }))
  expect(validateSubmission(spec, { ...good, route_candidates: routes })).toEqual({
    output: { ...good, route_candidates: routes.slice(0, 3) }, dropped: ['route_candidates: too_many'],
  })
})

it('A1 清空找不到逐字引文的主张', () => {
  const good = base()
  expect(validateSubmission(spec, { ...good, claim: { text: '全天都可以', quote: '我全天有空' } })).toEqual({
    output: good, dropped: ['claim.quote: not_verbatim'],
  })
})

it('A1 追问项不匹配、标题为空或理解理由为空时仍需重试', () => {
  const good = base()
  expect(validateSubmission(spec, { ...good, next_question: { ...good.next_question, slot: 'lean' } }).issues)
    .toEqual(['next_question.slot: invalid_dependency'])
  expect(validateSubmission(spec, { ...good, next_question: { ...good.next_question, title: ' ' } }).issues)
    .toEqual(['next_question.title: missing_field'])
  expect(validateSubmission(spec, { ...good, understanding_reason: '' }).issues)
    .toEqual(['understanding_reason: missing_field'])
})

it('A1 保留有效更正与待确认理由，丢弃无效取值与缺少来源的理由', () => {
  const good = base()
  const s = { ...spec, ids: { conditions: ['c'], reasons: ['r'] } }
  const correction = { ...good, utterance_kind: 'fact_correction', correction: { condition_id: 'c', value: 1, quote: current } }
  expect(validateSubmission(s, correction)).toEqual({ output: correction })
  for (const value of [-1, 2]) {
    expect(validateSubmission(s, { ...correction, correction: { ...correction.correction, value } })).toEqual({
      output: good, dropped: ['correction.value: out_of_range'],
    })
  }
  const pending_change = { from_reason_id: 'r', to_text: update.value, quote: update.quote }
  const preference = { ...good, utterance_kind: 'preference_change', pending_change }
  expect(validateSubmission(s, preference)).toEqual({ output: preference })
  expect(validateSubmission(s, { ...preference, pending_change: { ...pending_change, from_reason_id: 'old' } })).toEqual({
    output: good, dropped: ['pending_change.from_reason_id: unknown_id'], keepCurrentReason: true,
  })
  expect(validateSubmission(s, { ...preference, pending_change: { ...pending_change, to_text: '另编的理由' } })).toEqual({
    output: good, dropped: ['pending_change.to_text: not_verbatim'], keepCurrentReason: true,
  })
})
