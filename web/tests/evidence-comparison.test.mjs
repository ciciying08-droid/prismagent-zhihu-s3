import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { connect } from '../../scripts/competition-pages.mjs'
import { EVIDENCE_FOLD } from '../src/api/evidence.ts'
import { EvidenceComparison } from '../src/ui/evidenceComparison.ts'

const topic = '要不要先做公开数据分析？'
const claim = { id: 'direction-1', text: '先用公开数据验证', layer: 'claim', source: 'user', said: '方向', lean: true, revision: 1 }
const premise = { id: 'premise-1', text: '数据含有所需字段' }
const data = { claim: { topic, fields: {} }, premises: [premise], confirmedPremises: JSON.stringify([premise]) }
const a2 = { id: 'material-1', relation: '支持', supports: '可先用现成数据评估方向', limit: '只观察了一个院系' }
const source = { ...claim, materials: [a2] }
const matter = { topic, clues: [source] }
const related = { id: a2.id, status: '仅摘要', from: [source] }
const basis = JSON.stringify([topic, data.claim, data.confirmedPremises, [claim.id, claim.text, claim.revision]])
const fields = { personal: '', status: '尚未确认', relation: '支持', target: claim.id, difference: a2.limit, basis }

// Render the presentational component with the same injected hooks and element API as the artwork.
function component(overrides = {}) {
  const writes = []
  let props = { matter, data, material: related, save: async review => {
    writes.push({ type: 'geoAnnotate', key: 'decision-review', review })
    return true
  }, ...overrides }
  let nextHook = 0
  const state = []
  const React = {
    useState: initial => {
      const index = nextHook++
      state[index] ??= initial
      return [state[index], value => { state[index] = typeof value === 'function' ? value(state[index]) : value }]
    },
    useRef: initial => {
      const index = nextHook++
      return state[index] ??= { current: initial }
    },
    useId: () => 'test',
    useEffect: () => {},
  }
  const H = (type, attrs, ...children) => ({ type, props: attrs ?? {}, children })
  function walk(node) {
    if (Array.isArray(node)) return node.flatMap(walk)
    return node?.type ? [node, ...node.children.flatMap(walk)] : []
  }
  function render() {
    nextHook = 0
    const tree = EvidenceComparison({ React, H, ...props })
    const nodes = walk(tree)
    const text = node => typeof node === 'string' ? node : (Array.isArray(node) ? node : node?.children ?? []).map(text).join('')
    return {
      text: text(tree),
      root: tree,
      notice: label => nodes.find(node => node.props.role === 'status' && text(node).startsWith(label)),
      button: label => nodes.find(node => node.type === 'button' && text(node) === label),
      field: name => {
        const label = nodes.find(node => node.type === 'label' && text(node) === name)
        return nodes.find(node => node.props.id && node.props.id === label?.props.htmlFor)
      },
      form: nodes.find(node => node.type === 'form'),
    }
  }
  return { render, writes, change: patch => { props = { ...props, ...patch } } }
}

test('确认这个判断按 A2 的具体主张保存，无需填写个人情况', async () => {
  const app = component()
  const ui = app.render()
  assert.match(ui.text, /先用公开数据验证.*可先用现成数据评估方向/)
  assert.match(ui.text, /保存这条材料与主张或前提的关系/)
  assert.equal(ui.button('认可，保存'), undefined)
  assert.equal(ui.form, undefined)
  await ui.button('确认这个判断').props.onClick()
  assert.deepEqual(app.writes, [{ type: 'geoAnnotate', key: 'decision-review', review: { comparisons: { [a2.id]: fields } } }])
})

test('只有挂载线索或 A2 无法判断时，直接显示手填表单', () => {
  const withoutMatch = [{ id: a2.id }, ...['无法判断', '待复核'].map(relation => ({
    ...related, from: [{ ...source, materials: [{ ...a2, relation }] }],
  }))]
  for (const material of withoutMatch) {
    const ui = component({ material }).render()
    assert.equal(ui.button('确认这个判断'), undefined)
    assert.match(ui.text, /AI 没判断出这条材料对应哪一条，请你选/)
    assert.equal(ui.field('它对应哪一条？').props.value, '')
    assert.ok(ui.form)
  }
})

test('我来改时带入预填值，个人情况空白也能保存已选适用性', async () => {
  const app = component()
  app.render().button('不对，我来改').props.onClick()
  let ui = app.render()
  assert.equal(ui.field('它对应哪一条？').props.value, claim.id)
  assert.equal(ui.field('它和这一条有什么关系？').props.value, '支持')
  assert.equal(ui.field('这条材料在什么条件下适用？').props.value, a2.limit)
  assert.equal(ui.field('我的情况（选填）').props.value, '')
  ui.field('适合我的情况吗？').props.onChange({ target: { value: '存在差异' } })
  ui = app.render()
  await ui.form.props.onSubmit({ preventDefault() {} })
  assert.deepEqual(app.writes[0].review.comparisons[a2.id], { ...fields, status: '存在差异' })
})

test('刷新后从已保存内容显示确认文案', () => {
  const ui = component({ data: { ...data, comparisons: { [a2.id]: fields } } }).render()
  assert.match(ui.text, /已确认：这条材料支持「先用公开数据验证」/)
  assert.equal(ui.button('确认这个判断'), undefined)
  assert.equal(ui.notice('已确认').props.tabIndex, -1)
  assert.ok(ui.button('修改核对结果'))
})

test('旧版原始主张和已确认前提的核对仍可读', () => {
  const legacyBasis = JSON.stringify([topic, data.claim, data.confirmedPremises])
  for (const [target, text] of [['claim', topic], [premise.id, premise.text]]) {
    const ui = component({ data: { ...data, comparisons: { [a2.id]: { ...fields, target, basis: legacyBasis } } } }).render()
    assert.ok(ui.text.includes('已确认：这条材料支持「' + text + '」'))
  }
})

test('原始主张、关联的主张或已确认前提变化后提示重新核对', () => {
  const previous = { ...fields, relation: '限定', status: '存在差异', difference: '限同一批次数据', personal: '我只能用上一批次' }
  const saved = { ...data, comparisons: { [a2.id]: previous } }
  for (const overrides of [
    { matter: { ...matter, topic: '修改后的原始主张' } },
    { matter: { ...matter, clues: [{ ...source, text: '修改后的方向', revision: 2 }] } },
    { data: { ...saved, confirmedPremises: null } },
  ]) {
    const ui = component({ data: saved, ...overrides }).render()
    assert.match(ui.text, /请重新核对/)
    assert.doesNotMatch(ui.text, /已确认：/)
    assert.equal(ui.button('确认这个判断'), undefined)
    assert.equal(ui.field('它对应哪一条？').props.value, previous.target)
    assert.equal(ui.field('它和这一条有什么关系？').props.value, previous.relation)
    assert.equal(ui.field('适合我的情况吗？').props.value, previous.status)
    assert.equal(ui.field('这条材料在什么条件下适用？').props.value, previous.difference)
    assert.equal(ui.field('我的情况（选填）').props.value, previous.personal)
  }
})

test('过期但对象仍可选时可以原样确认并保存新依据', async () => {
  const previous = { ...fields, relation: '反驳', status: '符合', personal: '已有验证数据', difference: '同一院系适用' }
  const updated = { ...source, text: '先验证现有数据的质量', revision: 2 }
  const app = component({ matter: { ...matter, clues: [updated] }, data: { ...data, comparisons: { [a2.id]: previous } } })
  await app.render().form.props.onSubmit({ preventDefault() {} })
  assert.deepEqual(app.writes[0].review.comparisons[a2.id], { ...previous,
    basis: JSON.stringify([topic, data.claim, data.confirmedPremises, [updated.id, updated.text, updated.revision]]) })
})

test('过期前提不在选项里时只清空对象，重选后保存此前的纠正', async () => {
  const previous = { ...fields, target: premise.id, relation: '限定', status: '存在差异',
    difference: '限同一批次数据', personal: '我只能用上一批次', basis: JSON.stringify([topic, data.claim, data.confirmedPremises]) }
  const app = component({ data: { ...data, confirmedPremises: null, comparisons: { [a2.id]: previous } } })
  let ui = app.render()
  assert.match(ui.text, /原来对应的那条已被修改或删除，请重新选择/)
  assert.equal(ui.field('它对应哪一条？').props.value, '')
  assert.equal(ui.field('它和这一条有什么关系？').props.value, '限定')
  assert.equal(ui.button('保存核对结果').props.disabled, true)
  ui.field('它对应哪一条？').props.onChange({ target: { value: claim.id } })
  ui = app.render()
  await ui.form.props.onSubmit({ preventDefault() {} })
  assert.deepEqual(app.writes[0].review.comparisons[a2.id], { ...previous, target: claim.id,
    basis: JSON.stringify([topic, data.claim, null, [claim.id, claim.text, claim.revision]]) })
})

test('适用条件在材料详情展示，编辑已有的相同内容时由表单展示', () => {
  const app = component({ sourceLimit: a2.limit })
  const summary = app.render()
  assert.ok(!summary.text.includes(a2.limit))
  assert.ok(!summary.root.props['data-edits-source-limit'])
  summary.button('不对，我来改').props.onClick()
  const editor = app.render()
  assert.equal(editor.root.props['data-edits-source-limit'], true)
  editor.field('这条材料在什么条件下适用？').props.onChange({ target: { value: '我还需要原始记录' } })
  assert.ok(!app.render().root.props['data-edits-source-limit'])
})

for (const [name, path, mobile] of [['电脑版', 'web/artwork/PrismAgent-电脑版-V2.1.html', false],
  ['手机版', 'web/artwork/mobile/index.html', true]]) {
  test(name + '分栏变化后折叠区仍保留刚保存的卡片', async () => {
    const html = await readFile(new URL('../../' + path, import.meta.url), 'utf8')
    const ui = connect(/<script type="module">([\s\S]*?)<\/script>/.exec(html)[1], 'adapter.js', mobile)
    const source = ui.slice(ui.indexOf('function EvidenceFold('), ui.indexOf('function CompetitionFacts('))
    const fold = runInNewContext(source + '\nEvidenceFold', {
      EVIDENCE_FOLD,
      y: { useState: initial => [initial, () => {}], useLayoutEffect: () => {} },
      H: (type, props, ...children) => ({ type, props, children }),
    })
    const rows = Array.from({ length: EVIDENCE_FOLD + 2 }, (_, i) => ({ key: String(i) }))
    const last = rows.at(-1)
    const { children: [visible, toggle] } = fold({ rows, keepVisible: last.key })
    assert.deepEqual(visible, [...rows.slice(0, EVIDENCE_FOLD), last])
    assert.deepEqual(Array.from(toggle.children), ['展开其余 1 条'])
    assert.match(ui, /keepVisible:open===savedCard\?\.id\?open:null/)
    assert.match(ui, /confirmation\?\.focus\(\{preventScroll:true\}\)/)
  })
}
