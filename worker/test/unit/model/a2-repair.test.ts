import { expect, it } from 'vitest'
import type { A2 } from '@prism/shared'
import { validateSubmission, type RunSpec } from '../../../src/ai/attempt'

const summary = '这位作者说读博前三年主要在打基础，第四年才开始稳定发表论文。导师的支持程度差别很大。'
const spec: RunSpec = {
  runId: 'a2-repair', kind: 'A2', promptVersion: 'A2.v3', instructions: '', task: '',
  state: { claims: [{ id: 'c1', text: '读博要五年' }, { id: 'c2', text: '导师很重要' }] },
  manifest: { messages: [], nodes: ['c1', 'c2'], materials: ['m1'], profiles: [], references: [] },
  blocks: [{ tag: 'material', id: 'm1', text: summary, transient: true }],
}
type Item = A2['items'][number]
const item = (over: Partial<Item>): Item => ({
  material_id: 'm1', claim_id: 'c1', relation: 'limits', headline: '材料要点', supports: '材料提到发表周期较长。',
  does_not_support: '不能说明具体年限。', missing_conditions: [], quote: '', object_scope: '', ...over,
})

it('A2 只丢掉照抄摘要或引文不逐字的项，其余照常保存', () => {
  const good = item({ claim_id: 'c2', relation: 'supports', quote: '导师的支持程度差别很大' })
  const result = validateSubmission(spec, { items: [
    item({ supports: '这位作者说读博前三年主要在打基础，第四年才开始稳定发表论文' }),
    good,
    item({ quote: '读博一定要五年' }),
  ] })
  expect(result.issues).toBeUndefined()
  expect(result.output).toEqual({ items: [{ ...good, quote: '' }] })
  expect(result.checkedSearchQuotes).toEqual([0])
  expect(result.dropped).toEqual(['items[0].supports: forbidden_wording', 'items[2].quote: not_verbatim'])
})

it('A2 每一项都不合格时整次尝试失败', () => {
  const result = validateSubmission(spec, { items: [item({ claim_id: 'cx' })] })
  expect(result.output).toBeUndefined()
  expect(result.issues).toEqual(['items[0].claim_id: unknown_id'])
})

it('A2 空 items 仍然有效', () => {
  const result = validateSubmission(spec, { items: [] })
  expect(result.issues).toBeUndefined()
  expect(result.output).toEqual({ items: [] })
})
