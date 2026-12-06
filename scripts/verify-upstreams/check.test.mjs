// All observations in this file are synthetic and stay in memory. They exercise the offline classifier.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { MODEL_TOOL_DEFINITIONS } from '../../packages/shared/src/schemas/tools.ts'
import { MAX_TOKENS, inputUpperBound } from '../../worker/src/ai/config.ts'
import { PRICE_VERSION } from '../../worker/src/ops/deepseek-price.ts'
import { verify as verifyReceipts } from './check.mjs'

const fixtureBound = (model, format) => model === 'deepseek-flash' && ['tool', 'json'].includes(format)
  ? { upperBound: inputUpperBound } : undefined
const verify = record => verifyReceipts(record, fixtureBound)

const template = JSON.parse(readFileSync(new URL('./record-template.json', import.meta.url)))
function complete() {
  const commit = 'a'.repeat(40)
  const at = Date.parse('2026-11-27T02:00:00Z')
  const scenes = ['career', 'research']
  const record = { ...structuredClone(template), commit, configVersion: 'unit-test',
    t13: { commit, technicalEvidence: 'unit', humanEvidence: 'unit' }, deploymentApproval: 'unit',
    priceAndInputBoundEvidence: 'unit', dispatchInventoryEvidence: 'unit' }
  const add = (type, scenario, fields) => {
    const row = { type, scenario, commit, configVersion: record.configVersion, id: type + record.samples.length,
      at, environment: 'production', source: 'live', outcome: 'success', evidence: 'unit', ...fields }
    record.samples.push(row)
    return row
  }
  for (const [sceneIndex, scene] of scenes.entries()) {
    for (const id of ['01','02','07','08','04']) record.pathEvidence[scene][id] = 'unit'
    for (let i = 0; i < 5; i++) {
      const n = 5 * sceneIndex + i
      add('search', scene, { endpoint: ['zhihu_search','global_search'][sceneIndex], query: 'Q' + (i % 3 + 1), count: 5,
        at: at + n * 1000, endAt: at + n * 1000 + 800, upstreamMs: 100, accountGroup: 'unit', before: 100 - n, after: 99 - n,
        usedDelta: 1, fieldsVerified: true, contentKind: 'summary' })
    }
    const kinds = ['A1','A1','A1','A1','A1','A2','A3','A4','A5','A6']
    const matterId = scene + '-matter'
    const runIds = []
    for (const [i, kind] of [...kinds, ...(sceneIndex ? [] : Array(5).fill('probe'))].entries()) {
      const probe = kind === 'probe'
      const tool = MODEL_TOOL_DEFINITIONS[kind]?.name
      const maxTokens = probe ? 120 : MAX_TOKENS[kind]
      const run = add('model', scene, { model: 'deepseek-flash', measure: probe ? 'probe' : kind === 'A1' ? 'question' : 'product',
        kind, taskId: scene + i, matterId: probe ? null : matterId, attempt: 1, firstMs: 500, totalMs: 2500,
        promptId: 'unit', thinkingDisabled: true, pagesPhone: true, frameEvidence: 'unit', upstreamMs: 500,
        period: 'peak', priceVersion: PRICE_VERSION, inputBound: 760, finalBodyBytes: 200, messageCount: 3, maxTokens, reservedMicroCny: 1520 + maxTokens * 8,
        usage: { input: 80, cached: 0, output: 100 }, actualMicroCny: 960, invoiceEvidence: 'unit',
        requestNetworkTools: false, responseNetworkUse: false, billedNetworkUse: false, format: 'tool',
        forcedTool: tool, returnedTool: tool, chunks: 3, piPath: 'PiHarness', jsonValid: true, schemaValid: true,
        businessValid: true, authorized: true })
      record.dispatchedRunIds.push(run.id)
      if (!probe) { runIds.push(run.id); record.finalModes[kind] = 'tool' }
    }
    add('matterCost', scene, { matterId, runIds, fullPeakPathVerified: true })
    for (let i = 0; i < 3; i++) add('profile', scene, { firstNodeMs: 4200, totalMs: 25_000, sourcesVerified: true,
      expectedNodes: ['a','b'], receivedNodes: ['a','b'], resumedInOrder: true })
    add('phone', scene, { runId: runIds[0], clockEvidence: 'unit', clientMinusServerMs: 20,
      pagesSameOrigin: true, mainlandMobileData: true, vpnOff: true, progressivePaint: true,
      frames: [{ seq: 4, serverMs: 10, clientMs: 80 }, { seq: 5, serverMs: 360, clientMs: 470 }] })
  }
  add('runtime', 'career', { source: 'deployed', environment: 'preview', directMs: 50, separateMs: 80, reserveMs: 10,
    purgedAfterReopen: true, evictedMatterRecovered: true })
  for (const variant of ['ordinary','lateModel','lateSearch']) add('delete', 'research', { source: 'deployed',
    variant, isolatedVisitor: true, controlReadable: true, releasedAfterDelete: true,
    hits: { original: 0, reopened: 0, cursor: 0, replay: 0, export: 0, piHistory: 0 } })
  add('pitr', 'research', { source: 'deployed', environment: 'preview', isolated: true, earlyDenied: true,
    missingMarkerDenied: true, validPointProtected: true })
  return record
}

test('空模板八项全部待核实，分位数为空', () => {
  const result = verify(template)
  assert.equal(result.status, 'PENDING')
  assert.ok(Object.values(result.checks).every(gate => gate.status === 'PENDING'))
  assert.equal(result.checks.P2.summary.A1First.p50, null)
})

test('字段齐全且达标的合成对照能覆盖所有判定分支', () => {
  const result = verify(complete())
  assert.equal(result.status, 'PASS', JSON.stringify(result.checks))
})

for (const source of ['replay', 'fake']) test(source + ' 不进入现场分母', () => {
  const record = complete()
  record.samples.forEach(row => { row.source = source })
  const result = verify(record)
  assert.notEqual(result.status, 'PASS')
  assert.ok(Object.entries(result.checks).filter(([key]) => key !== 'release').every(([, gate]) => gate.status !== 'PASS'))
  assert.equal(result.checks.P6.summary['A1-tool'].firstTotal, 0)
})

const firstModel = r => r.samples.find(s => s.kind === 'A1')
for (const [name, gate, change, expected] of [
  ['缺 usage', 'P5', r => { firstModel(r).usage = null }, 'PENDING'],
  ['缺缓存用量', 'P5', r => { delete firstModel(r).usage.cached }, 'PENDING'],
  ['缺账本实扣', 'P5', r => { firstModel(r).actualMicroCny = null }, 'PENDING'],
  ['重试未入账', 'P5', r => { r.dispatchedRunIds.push('retry') }, 'PENDING'],
  ['超预留且 usage 缺失', 'P5', r => { const m = firstModel(r); m.usage = null; m.actualMicroCny = m.reservedMicroCny + 1 }, 'FAIL'],
  ['分项已证明超额', 'P5', r => { firstModel(r).usage = { output: 50_000 }; firstModel(r).actualMicroCny = null }, 'FAIL'],
  ['已冻结请求与报价不符', 'P5', r => { firstModel(r).finalBodyBytes++ }, 'FAIL'],
  ['实扣与 usage 不符', 'P5', r => { firstModel(r).actualMicroCny = 1 }, 'FAIL'],
  ['未知模型联网计费', 'P5', r => { firstModel(r).billedNetworkUse = null }, 'PENDING'],
  ['真实模型产生检索费用', 'P5', r => { firstModel(r).billedNetworkUse = true }, 'FAIL'],
  ['搜索并行', 'P1', r => { r.samples[1].at = r.samples[0].at }, 'FAIL'],
  ['首字超时', 'P2', r => { r.samples.filter(s => s.kind === 'A1').forEach(s => { s.firstMs = 3700; s.totalMs = 3800 }) }, 'FAIL'],
  ['节点重复', 'P3', r => { r.samples.find(s => s.type === 'profile').receivedNodes = ['a','a'] }, 'FAIL'],
  ['把本地开销当部署结果', 'P4', r => { r.samples.find(s => s.type === 'runtime').environment = 'local' }, 'PENDING'],
  ['选错工具', 'P6', r => { r.samples.filter(s => s.kind === 'A2').forEach(s => { s.returnedTool = 'other' }) }, 'FAIL'],
  ['分片未经过 Pi', 'P6', r => { r.samples.filter(s => s.kind === 'A3').forEach(s => { s.piPath = 'direct' }) }, 'FAIL'],
  ['手机帧整段缓冲', 'P7', r => { r.samples.find(s => s.type === 'phone').frames[1].clientMs = 4000 }, 'FAIL'],
  ['手机全部帧同批到达', 'P7', r => { r.samples.find(s => s.type === 'phone').frames.forEach(f => { f.clientMs = 500 }) }, 'FAIL'],
  ['已删除内容重现', 'P8', r => { r.samples.find(s => s.type === 'delete').hits.piHistory = 1 }, 'FAIL'],
  ['缺预览 PITR', 'P8', r => { r.samples = r.samples.filter(s => s.type !== 'pitr') }, 'PENDING'],
  ['不同冻结提交', 'release', r => { r.t13.commit = 'b'.repeat(40) }, 'PENDING'],
]) test(name, () => {
  const record = complete()
  change(record)
  const result = verify(record)
  assert.equal(result.checks[gate].status, expected)
  assert.notEqual(result.status, 'PASS')
})

test('严格工具失败的原记录保留，仅同一种调用、同一 Pi 路径的 JSON 复测可形成最终结论', () => {
  const r = complete()
  const failed = r.samples.filter(row => row.kind === 'A2')
  for (const row of failed) {
    row.outcome = 'failure'; row.reason = 'tool_not_selected'; row.handling = 'json_retest'; row.jsonValid = false
    const id = 'retest-' + row.id
    r.samples.push({ ...row, id, taskId: id, outcome: 'success', format: 'json', retestOf: row.id,
      jsonValid: true, responseFormat: 'json_object', forcedTool: null, returnedTool: null })
    r.dispatchedRunIds.push(id)
    r.samples.find(s => s.type === 'matterCost' && s.matterId === row.matterId).runIds.push(id)
  }
  r.finalModes.A2 = 'json'
  const valid = verify(r)
  assert.equal(valid.status, 'PASS', JSON.stringify(valid.checks.P6))
  assert.equal(valid.checks.P6.summary['A2-tool'].firstValid, 0)
  r.samples.find(s => s.retestOf).piPath = 'direct'
  assert.notEqual(verify(r).checks.P6.status, 'PASS')
})

test('实际运行时缺少已审定上界时，完整收据也不能通过 P5', () => {
  assert.equal(verifyReceipts(complete(), () => undefined).checks.P5.status, 'PENDING')
})

test('按最终请求的模型和格式重新报价；不匹配的模板保持待核实', () => {
  assert.equal(verifyReceipts(complete(), () => ({ upperBound: () => 1 })).checks.P5.status, 'FAIL')
  const sample = complete()
  firstModel(sample).format = 'unverified'
  assert.equal(verify(sample).checks.P5.status, 'PENDING')
})
