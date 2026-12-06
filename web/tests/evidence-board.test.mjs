// T-BOARD 验收：真实事项按 A2 关系分到支持/反对栏；搜索材料的限制文案；卡片默认一行、每组超过 5 条折叠。
// 电脑版原件不改，打包时替换；手机版（web/artwork/mobile）走同一组替换。
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { isPending, layerOf, pendingSlotOf } from '../src/features/board-layers.ts'
import { EVIDENCE_FOLD, evidenceLimitation, evidenceRelation } from '../src/api/evidence.ts'
import { connect } from '../../scripts/competition-pages.mjs'

const root = new URL('../../', import.meta.url)
const claim = (id, text, extra = {}) => ({ id, text, layer: 'claim', source: 'user', materials: [], ...extra })
function material(id, links, extra = {}) {
  const base = { id, source: '一位答主的转岗经历', status: '仅摘要', platform: '知乎', quote: '', excerpt: '', ...extra }
  const from = links.map(([clue, relation, detail = {}]) => {
    clue.materials.push({ ...base, relation, ...detail })
    return clue
  })
  return { ...base, ...(links[0] ? { relation: links[0][1], ...(links[0][2] ?? {}) } : {}), from }
}

test('真实事项直接使用 A2 的有效关系，按当前倾向、原始主张、理由的顺序选主张', () => {
  const lean = claim('lean', '转岗做产品经理', { said: '方向', lean: true })
  const other = claim('other', '留在运营岗', { said: '方向' })
  const reason = claim('reason', '产品岗空间更大', { said: '理由' })
  const topic = claim('topic', '要不要转产品')
  const supported = material('e1', [[other, '支持'], [lean, '反驳', { headline: '转岗半年后又回运营', supports: 'a', limit: 'b', missing: ['团队'], scope: '一位答主' }]])
  assert.deepEqual(evidenceRelation(supported), { relation: '反驳', scopeLabel: '当前倾向「转岗做产品经理」',
    detail: { headline: '转岗半年后又回运营', supports: 'a', limit: 'b', missing: ['团队'], scope: '一位答主' },
    claim: lean })
  assert.equal(evidenceRelation(material('e2', [[reason, '限定'], [topic, '支持']])).scopeLabel, '原始主张')
  assert.equal(evidenceRelation(material('e3', [[reason, '支持']])).scopeLabel, '理由「产品岗空间更大」')
  assert.equal(evidenceRelation(material('e4', [[other, '限定']])).scopeLabel, '方向「留在运营岗」')
  assert.equal(evidenceRelation(material('e5', [[lean, '无法判断']])), undefined)
  assert.equal(evidenceRelation(material('e6', [])), undefined)
  // AI 节点和待补充项不是主张。
  const ai = claim('ai', 'AI 节点', { source: 'ai' })
  assert.equal(evidenceRelation(material('e7', [[ai, '支持']])), undefined)
  // 按前提筛选时只认所选主张上的关系。
  assert.equal(evidenceRelation(material('e8', [[lean, '支持']]), 'other'), undefined)
  assert.equal(evidenceRelation(material('e9', [[lean, '支持']]), 'lean').relation, '支持')
  const stale = material('e10', [[lean, '待复核'], [other, '支持']])
  assert.equal(evidenceRelation(stale, 'lean').relation, '待复核')
  assert.equal(evidenceRelation(stale).relation, '支持')
})

test('限制文案：搜索材料标明只读了摘要，"缺少原文"只给确实没有正文的材料', () => {
  assert.equal(evidenceLimitation({ status: '仅摘要', quote: '', excerpt: '' }, true), '依据知乎搜索摘要，未读全文')
  assert.equal(evidenceLimitation({ status: '仅摘要', quote: '', excerpt: '' }, false), '依据知乎搜索摘要，未读全文')
  assert.equal(evidenceLimitation({ status: '仅摘要', platform: '网页', quote: '', excerpt: '' }, false), '依据全网搜索摘要，未读全文')
  assert.equal(evidenceLimitation({ status: '仅链接' }, true), '当前仅有链接，未核对原文是否支持此判断')
  assert.equal(evidenceLimitation({ status: '用户转述', excerpt: '同事说带教每周一次' }, true), '可作背景参考，当前内容无法直接支持本次判断')
  assert.equal(evidenceLimitation({ status: '用户转述', excerpt: '同事说带教每周一次' }, false), null)
  assert.equal(evidenceLimitation({ status: '用户转述', excerpt: '' }, true), '当前材料缺少可核对的原文，暂无法支持判断')
  assert.equal(EVIDENCE_FOLD, 5)
})

test('分层优先使用投影；新旧待补充节点按槽位分层', () => {
  const node = { id: 'node', kind: '可能原因' }
  for (const [layer, index] of [['claim', 0], ['evidence', 1], ['assumption', 2], ['blindspot', 3], ['variable', 4]]) {
    assert.equal(layerOf({ ...node, layer, condition: 'c1' }), index)
  }
  assert.equal(layerOf({ ...node, kind: '可以试做' }), null)
  assert.equal(layerOf({ ...node, kind: '可能没想到' }), 3)
  assert.equal(layerOf({ ...node, condition: 'c1' }), 4)
  assert.equal(isPending(node), false)
  for (const [row, slot, index] of [
    [{ ...node, missingSlot: 'experience', layer: 'assumption' }, 'experience', 1],
    [{ ...node, missingSlot: 'limit' }, 'limit', 0],
    [{ ...node, id: 'missing-experience' }, 'experience', 1],
    [{ ...node, id: 'missing-limit' }, 'limit', 0],
  ]) {
    assert.equal(isPending(row), true)
    assert.equal(pendingSlotOf(row), slot)
    assert.equal(layerOf(row), index)
  }
})

async function moduleOf(path) {
  const html = await readFile(new URL(path, root), 'utf8')
  return /<script type="module">([\s\S]*?)<\/script>/.exec(html)[1]
}

for (const [name, path, mobile] of [['电脑版', 'web/artwork/PrismAgent-电脑版-V2.1.html', false],
  ['手机版', 'web/artwork/mobile/index.html', true]]) {
  test(name + '打包后：两种改题均在保存成功后清除主张和前提确认', async () => {
    const ui = connect(await moduleOf(path), 'adapter.js', mobile)
    const source = ui.slice(ui.indexOf('function ReviewClaim({'), ui.indexOf('function PrismDelete('))
    const dialog = Symbol('ReviewTextDialog')
    let success = false
    const calls = []
    const claim = runInNewContext(source + '\nReviewClaim', {
      H: (type, props, ...children) => ({ type, props, children }),
      S: () => ({ run: async command => { calls.push(command); return success } }),
      y: { useState: () => ['topic', () => {}] },
      Ie: () => ({}), claimValid: () => true, reviewFields: [], reviewClaimSpans: () => [],
      ReviewFooter: Symbol('ReviewFooter'), ReviewTextDialog: dialog, TopicBasisBanner: Symbol('TopicBasisBanner'),
    })({ matter: { topic: '原题', clues: [] }, data: {}, pending: [],
      save: async patch => { calls.push(patch); return true } })
    const save = claim.children.find(child => child?.type === dialog).props.save
    for (const changeType of ['wording', 'decision']) {
      const edit = { type: 'editClaim', text: '新题', changeType }
      success = false
      assert.equal(await save('新题', changeType), false)
      assert.deepEqual(JSON.parse(JSON.stringify(calls.splice(0))), [edit])
      success = true
      assert.equal(await save('新题', changeType), true)
      assert.deepEqual(JSON.parse(JSON.stringify(calls.splice(0))), [edit, { claim: null, confirmedPremises: null }])
    }
  })

  test(name + '打包后：待补充卡片回到对应层，旧前提里的占位项被过滤', async () => {
    const ui = connect(await moduleOf(path), 'adapter.js', mobile)
    assert.match(ui, /const Ze=layerOf,Qe=isPending/)
    assert.match(ui, /slot:pendingSlotOf\(e\)/)
    assert.match(ui, /clues\.filter\(clue=>Qe\(clue\)&&Ze\(clue\)===1\)/)
    assert.match(ui, /pending\.map\(item=>H\(an,\{key:item.id,item,layerIndex:0\}\)\)/)
    assert.match(ui, /pending\.map\(item=>H\(an,\{key:item.id,item,layerIndex:1\}\)\)/)
    const source = ui.slice(ui.indexOf('function filteredReviewData('), ui.indexOf('const exampleNotice='))
    const readReview = runInNewContext(source + '\nfilteredReviewData', { reviewKey: 'decision-review', isPending })
    const premises = [{ id: 'real', text: '前提' }, { id: 'uuid-pending', text: '现有占位' }, { id: 'missing-limit', text: '旧占位' }]
    assert.deepEqual(readReview({
      clues: [{ id: 'uuid-pending', missingSlot: 'experience' }],
      geoV2: { annotations: { 'decision-review': { review: { premises } } } },
    }).premises, [premises[0]])
  })

  test(name + '打包后：去掉示例原题判断，卡片默认一行，每组超过 5 条折叠', async () => {
    const original = await moduleOf(path)
    const ui = connect(original, 'adapter.js', mobile)
    const start = ui.indexOf('function ReviewEvidence({'), end = ui.indexOf('function ReviewClaimContext(')
    assert.ok(start > 0 && end > start)
    const evidence = ui.slice(start, end)
    const relationship = evidence.slice(evidence.indexOf('function relationship('), evidence.indexOf('const relationOf='))
    // 真实事项先用 A2 关系；示例原题判断只留给演示样例的前提匹配。
    assert.ok(relationship.indexOf('evidenceRelation(material,filter)') >= 0)
    assert.ok(relationship.indexOf('evidenceRelation(material,filter)') < relationship.indexOf('view.scenarios[matter.scenario].prompt'))
    assert.match(evidence, /limitation:evidenceLimitation\(material,other\)/)
    assert.doesNotMatch(evidence, /PrismLongList/)
    assert.match(evidence, /H\(EvidenceFold,\{target,keepVisible:.*?,rows:/)
    assert.match(ui, /function EvidenceFold\(/)
    assert.match(ui, /checked\?\.relation==='待复核'/)
    assert.match(ui, /H\(UnassociatedReasons,\{reasons:reasons\.filter/)
    assert.match(ui, /H\(UnassociatedReasons,\{reasons:matter\.setup\?\.unassociatedReasons/)
    assert.match(ui, /run\(\{type:'linkReason',reasonId:reason\.id,routeId:route\.id\}\)/)
    assert.match(ui, /'归到 '\+route\.text/)
    assert.match(ui, /展开其余 /)
    const card = ui.slice(ui.indexOf('function ReviewEvidenceCard('), start)
    assert.match(card, /detail\?\.headline\|\|material\.headline/)
    assert.match(card, /active&&H\(EvidenceComparison,\{React:y,H,matter,data,material,sourceLimit:detail\?\.limit\|\|material\.limit,filter,drafts:evidenceDrafts,save\}\)/)
    assert.doesNotMatch(card, /saveComparison|保存对照/)
    assert.doesNotMatch(card, /H\('strong',null,material\.supports\|\|/)
    for (const label of ['能支持什么', '适用条件', '缺少的条件', '适用范围']) assert.ok(card.includes("'" + label + "'"), label)
    assert.match(ui, /^import \{[^}]*evidenceRelation,evidenceLimitation,EVIDENCE_FOLD[^}]*\} from "\.\/adapter\.js"/)
  })
}
