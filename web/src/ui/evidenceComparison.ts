// The competition artwork owns its React runtime. React v2 uses the same component.
import type { ReviewPatch } from '@prism/shared/validation'
import type { ChangeEvent, FormEvent } from 'react'
import { evidenceRelation, isEvidenceClaim, type EvidenceMaterial } from '../api/evidence.ts'

type Comparison = NonNullable<ReviewPatch['comparisons']>[string]
type Fields = Omit<Comparison, 'basis'>
type ReviewMatter = { topic: string; clues: NonNullable<EvidenceMaterial['from']> }

const RELATIONS = {
  待核对: '还不能判断',
  支持: '支持',
  反驳: '反驳',
  限定: '说明适用范围有限',
  背景: '提供背景',
} satisfies Record<Fields['relation'], string>
const STATUSES = { 尚未确认: '还没核对', 符合: '符合我的情况', 存在差异: '和我的情况有差别' }
const EMPTY: Fields = { personal: '', status: '尚未确认', target: '', relation: '待核对', difference: '' }
const REVIEW_TEXT_MAX = 2000

function confirmedPremises(matter: ReviewMatter, data: ReviewPatch) {
  return data.claim?.topic === matter.topic && data.confirmedPremises === JSON.stringify(data.premises ?? [])
    ? data.premises ?? []
    : []
}

function comparisonBasis(matter: ReviewMatter, data: ReviewPatch, target: string) {
  const snapshot: unknown[] = [matter.topic, data.claim ?? null, data.confirmedPremises ?? null]
  const clue = matter.clues.find(row => row.id === target && isEvidenceClaim(row))
  // Legacy comparisons used the original claim or a confirmed premise. Only a
  // concrete user claim needs its own text/revision in the existing basis field.
  if (clue && !confirmedPremises(matter, data).some(row => row.id === target)) {
    snapshot.push([clue.id, clue.text, clue.revision ?? null])
  }
  return JSON.stringify(snapshot)
}

export function savedEvidenceComparison(matter: ReviewMatter, data: ReviewPatch, id: string) {
  const saved = data.comparisons?.[id]
  if (saved && saved.basis === comparisonBasis(matter, data, saved.target) &&
    (!saved.target || targetOptions(matter, data).has(saved.target))) return saved
}

function targetOptions(matter: ReviewMatter, data: ReviewPatch) {
  const options = new Map<string, string>()
  if (matter.topic.trim()) options.set('claim', matter.topic)
  for (const clue of matter.clues.filter(isEvidenceClaim)) {
    if (!clue.said && clue.text === matter.topic) continue
    options.set(clue.id, clue.text)
  }
  for (const row of confirmedPremises(matter, data)) options.set(row.id, row.text)
  return options
}

function relationStatement(relation: Fields['relation'], target: string) {
  const label = '「' + target + '」'
  switch (relation) {
    case '支持': return '这条材料支持' + label
    case '反驳': return '这条材料反驳' + label
    case '限定': return '这条材料说明' + label + '的适用范围有限'
    case '背景': return '这条材料为' + label + '提供背景'
    case '待核对': return '这条材料和' + label + '的关系还需核对'
  }
}

function confirmation(comparison: Comparison, target: string | undefined) {
  if (!target) return '已保存核对结果：这条材料暂未关联到主张或前提。'
  const statement = relationStatement(comparison.relation, target)
  return comparison.relation === '待核对' ? '已保存核对结果：' + statement + '。' : '已确认：' + statement
}

export type EvidenceComparisonDrafts = Map<string, { context: string; fields: Fields }>
interface Props {
  React: Pick<typeof import('react'), 'useState' | 'useRef' | 'useId' | 'useEffect'>
  H: typeof import('react').createElement
  matter: ReviewMatter
  data: ReviewPatch
  material: EvidenceMaterial
  sourceLimit?: string
  filter?: string
  drafts?: EvidenceComparisonDrafts
  save: (patch: ReviewPatch) => Promise<unknown>
}

export function EvidenceComparison({ React, H, matter, data, material, sourceLimit, filter, drafts, save }: Props) {
  const id = React.useId()
  const localDrafts = React.useRef<EvidenceComparisonDrafts>(new Map())
  const draftMap = drafts ?? localDrafts.current
  const [busy, setBusy] = React.useState(false)
  const [, redraw] = React.useState(0)
  const locked = React.useRef(false)
  const focusOnEdit = React.useRef(false)
  const targetSelect = React.useRef<HTMLSelectElement>(null)

  const targets = targetOptions(matter, data)
  const context = JSON.stringify([comparisonBasis(matter, data, ''), [...targets]])
  const saved = savedEvidenceComparison(matter, data, material.id)
  const stale = saved ? undefined : data.comparisons?.[material.id]
  const missingTarget = Boolean(stale?.target && !targets.has(stale.target))
  const checked = saved || stale || material.status === '仅链接' ? undefined
    : evidenceRelation(material, filter) ?? evidenceRelation(material)
  const target = checked && !checked.claim.said && checked.claim.text === matter.topic ? 'claim' : checked?.claim.id
  const suggestion = checked && target && targets.get(target) === checked.claim.text &&
    (checked.relation === '支持' || checked.relation === '反驳' || checked.relation === '限定')
    ? { target, relation: checked.relation, text: checked.claim.text,
        supports: checked.detail.supports?.trim(), limit: checked.detail.limit }
    : undefined
  const suggestedFields: Fields = {
    ...EMPTY,
    target: suggestion?.target ?? '',
    relation: suggestion?.relation ?? EMPTY.relation,
    difference: suggestion?.limit?.trim().slice(0, REVIEW_TEXT_MAX).replace(/[\uD800-\uDBFF]$/u, '') ?? '',
  }

  const draft = draftMap.get(material.id)
  const editing = draft?.context === context
  const fields = editing ? draft.fields : saved ?? (stale ? { ...stale, target: missingTarget ? '' : stale.target } : suggestedFields)
  const reselectTarget = missingTarget && !fields.target
  const showForm = editing || (!saved && !suggestion)
  React.useEffect(() => {
    if (editing && focusOnEdit.current) {
      focusOnEdit.current = false
      targetSelect.current?.focus()
    }
  }, [editing])

  function edit(patch: Partial<Fields> = {}) {
    const { personal, status, relation, target, difference } = { ...fields, ...patch }
    draftMap.set(material.id, { context, fields: { personal, status, relation, target, difference } })
    redraw(value => value + 1)
  }
  function openEditor() {
    focusOnEdit.current = true
    edit()
  }
  async function persist({ personal, status, relation, target, difference }: Fields) {
    if (locked.current || reselectTarget) return
    locked.current = true
    setBusy(true)
    try {
      const result = await save({ comparisons: { ...data.comparisons, [material.id]: {
        personal: personal.trim(), status, relation, target, difference: difference.trim(),
        basis: comparisonBasis(matter, data, target),
      } } })
      if (result && draftMap.get(material.id) === draft) draftMap.delete(material.id)
    } finally {
      locked.current = false
      setBusy(false)
    }
  }
  function field(key: keyof Fields, label: string, hint: string) {
    const controlId = id + '-' + key
    const attributes = {
      id: controlId, value: fields[key], 'aria-describedby': controlId + '-hint', disabled: busy,
      onChange: (event: ChangeEvent<HTMLSelectElement | HTMLTextAreaElement>) => {
        const value = event.target.value
        edit(key === 'target' && !reselectTarget ? { target: value, relation: '待核对' } : { [key]: value })
      },
    }
    let control
    if (key === 'target') {
      control = H('select', { ...attributes, ref: targetSelect, required: missingTarget },
        H('option', { value: '' }, '暂未关联'),
        [...targets].map(([value, text]) => H('option', { key: value, value }, text)))
    } else if (key === 'relation' || key === 'status') {
      const options = key === 'relation' ? RELATIONS : STATUSES
      control = H('select', { ...attributes, disabled: busy || (key === 'relation' && !fields.target) },
        Object.entries(options).map(([value, text]) => H('option', { key: value, value }, text)))
    } else {
      control = H('textarea', { ...attributes, rows: 2, maxLength: REVIEW_TEXT_MAX })
    }
    return H('div', { className: 'evidence-comparison-field' },
      H('label', { htmlFor: controlId }, label),
      H('small', { id: controlId + '-hint' }, hint),
      control)
  }

  return H('section', { className: 'evidence-comparison', 'aria-label': '核对这条材料', 'aria-busy': busy,
    'data-edits-source-limit': showForm && fields.difference !== '' && fields.difference === sourceLimit?.trim() || undefined },
    stale && H('p', { className: 'evidence-comparison-notice', role: 'status' }, '主张或前提已有变化，请重新核对。'),
    saved && H('p', { className: 'evidence-comparison-notice evidence-comparison-confirmation', role: 'status', tabIndex: -1 },
      confirmation(saved, targets.get(saved.target))),
    !editing && saved && H('div', { className: 'evidence-comparison-actions' },
      H('button', { type: 'button', className: 'v2-secondary', onClick: openEditor }, '修改核对结果')),
    !editing && !saved && suggestion && H('div', { className: 'evidence-comparison-summary' },
      H('p', null, H('strong', null, 'AI 判断'), ' ', relationStatement(suggestion.relation, suggestion.text), '。'),
      suggestion.supports && suggestion.supports !== suggestion.text && H('p', null, '它能说明什么：', suggestion.supports),
      H('p', null, '确认后会保存这条材料与主张或前提的关系。'),
      H('div', { className: 'evidence-comparison-actions' },
        H('button', { type: 'button', className: 'layer-save evidence-comparison-primary', disabled: busy,
          onClick: () => persist(suggestedFields) },
          busy ? '正在保存…' : '确认这个判断'),
        H('button', { type: 'button', className: 'v2-secondary', disabled: busy, onClick: openEditor }, '不对，我来改'))),
    !saved && !stale && !suggestion && H('p', { className: 'evidence-comparison-notice' }, 'AI 没判断出这条材料对应哪一条，请你选。'),
    showForm && H('form', { className: 'review-form evidence-comparison-form',
      onSubmit: (event: FormEvent) => { event.preventDefault(); return persist(fields) } },
      field('target', '它对应哪一条？', reselectTarget ? '原来对应的那条已被修改或删除，请重新选择。'
        : '选出这条材料能帮你核对的主张或前提。'),
      field('relation', '它和这一条有什么关系？', '选它是支持、反驳，还是说明适用范围有限。'),
      field('difference', '这条材料在什么条件下适用？', '写下材料适用的范围，以及它无法说明的情况。'),
      field('status', '适合我的情况吗？', '看材料里的条件与你的情况是否相符。'),
      field('personal', '我的情况（选填）', '补充你自己的条件，方便以后回看。'),
      H('button', { className: 'layer-save evidence-comparison-primary', type: 'submit', disabled: busy || reselectTarget },
        busy ? '正在保存…' : '保存核对结果')))
}
