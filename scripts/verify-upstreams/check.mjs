// Offline only. Node 24 loads the same versioned prices and tool names as the Worker.
import { readFileSync } from 'node:fs'
import { MAX_TOKENS, liveInputBound } from '../../worker/src/ai/config.ts'
import { TOOL_KINDS, MODEL_TOOL_DEFINITIONS } from '../../packages/shared/src/schemas/tools.ts'
import { PRICE_VERSION, costMicroCny, pricePeriodAt } from '../../worker/src/ops/deepseek-price.ts'

const scenes = ['career', 'research']
const endpoints = ['zhihu_search', 'global_search']
const types = ['search', 'model', 'profile', 'runtime', 'matterCost', 'phone', 'delete', 'pitr']
const results = ['success', 'failure', 'truncated', 'degraded']
const text = value => typeof value === 'string' && value.trim().length > 0
const number = value => Number.isFinite(value) && value >= 0
const integer = value => Number.isSafeInteger(value) && value >= 0
const list = value => Array.isArray(value) ? value : []
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const sameSet = (a, b) => a.length === b.length && new Set(a).size === a.length && a.every(x => b.includes(x))
const succeeded = rows => rows.filter(row => row.outcome === 'success')

function stats(values) {
  const a = values.filter(Number.isFinite).sort((x, y) => x - y)
  const quantile = p => {
    if (!a.length) return null
    const i = (a.length - 1) * p
    return a[Math.floor(i)] + (a[Math.ceil(i)] - a[Math.floor(i)]) * (i % 1)
  }
  return { n: a.length, min: a[0] ?? null, p50: quantile(.5), p90: quantile(.9), max: a.at(-1) ?? null }
}

function section() {
  const pending = new Set(), failures = new Set()
  return {
    pending, failures, summary: {},
    need(condition, reason) { if (!condition) pending.add(reason) },
    check(condition, reason) { if (!condition) failures.add(reason) },
    result() { return { status: failures.size ? 'FAIL' : pending.size ? 'PENDING' : 'PASS',
      pending: [...pending], failures: [...failures], summary: this.summary } },
  }
}

function coverage(gate, rows) {
  for (const scene of scenes) gate.need(rows.some(row => row.scenario === scene), '缺 ' + scene + ' 样本')
}

function measure(gate, name, rows, field, limits = {}) {
  const values = rows.map(row => row[field])
  gate.need(values.every(number), name + ' 缺有效耗时')
  const summary = stats(values.filter(number))
  gate.summary[name] = summary
  for (const [metric, max] of Object.entries(limits)) {
    if (summary.n) gate.check(summary[metric] <= max, name + '.' + metric + ' 超过 ' + max + ' ms')
  }
}

function evidenceRows(gate, record, kind) {
  const all = list(record.samples).filter(row => row?.type === kind)
  const operations = ['runtime', 'delete', 'pitr'].includes(kind)
  const real = all.filter(row => row.source === 'live' || (operations && row.source === 'deployed'))
  const rows = real.filter(row => ['preview', 'production'].includes(row.environment) && text(record.configVersion) && text(record.commit) && row.commit === record.commit &&
    row.configVersion === record.configVersion && scenes.includes(row.scenario) && text(row.id) && text(row.evidence) &&
    results.includes(row.outcome) && integer(row.at) && row.at > 0)
  gate.need(rows.length === real.length, kind + ' 有记录缺元数据或版本不符')
  gate.need(rows.length > 0, kind + ' 无有效现场样本')
  gate.summary[kind] = { eligible: rows.length, excluded: all.length - rows.length,
    ...Object.fromEntries(results.map(status => [status, rows.filter(row => row.outcome === status).length])) }
  for (const row of rows.filter(row => row.outcome !== 'success')) {
    gate.need(text(row.reason) && text(row.handling), row.id + ' 缺失败原因或处理结果')
  }
  return rows
}

function search(gate, rows) {
  coverage(gate, succeeded(rows))
  const sorted = [...rows].sort((a, b) => a.at - b.at)
  for (const [i, row] of sorted.entries()) {
    gate.need(endpoints.includes(row.endpoint) && ['Q1', 'Q2', 'Q3'].includes(row.query) && row.count === 5 &&
      integer(row.endAt) && row.endAt >= row.at && text(row.accountGroup), row.id + ' 缺同账号串行检索记录')
    if (i) gate.check(sorted[i - 1].endAt <= row.at && sorted[i - 1].accountGroup === row.accountGroup, '检索并发或账号变化，余额差无法归因')
    gate.need([row.before, row.after, row.usedDelta].every(integer), row.id + ' 缺额度读数')
    if ([row.before, row.after, row.usedDelta].every(integer)) {
      gate.check(row.before > 0 && row.before - row.after === row.usedDelta, row.id + ' 余额差与使用量不符')
    }
    if (row.outcome === 'success') gate.check(row.fieldsVerified === true && row.contentKind === 'summary', row.id + ' 返回字段或摘要性质未核实')
  }
  for (const endpoint of endpoints) {
    const group = succeeded(rows).filter(row => row.endpoint === endpoint)
    gate.need(group.length >= 5 && new Set(group.map(row => row.query)).size === 3, endpoint + ' 需 ≥5 次成功并覆盖 Q1–Q3')
    measure(gate, endpoint, group, 'upstreamMs', { p50: 1500 })
  }
}

function firstQuestion(gate, rows) {
  const probes = succeeded(rows).filter(row => row.measure === 'probe')
  const a1 = succeeded(rows).filter(row => row.measure === 'question' && row.kind === 'A1' && row.attempt === 1)
  gate.need(probes.length >= 5 && probes.every(row => row.maxTokens === 120 && row.thinkingDisabled === true &&
    text(row.promptId) && row.promptId === probes[0].promptId), '需同提示、关思考、120 tokens 的 5 笔真实基线')
  gate.need(a1.length >= 10 && a1.every(row => row.pagesPhone === true && text(row.frameEvidence)), '需从手机 Pages 入口取 ≥10 次实际 A1 首问与帧记录')
  coverage(gate, a1)
  for (const [name, group] of [['probe', probes], ['A1', a1]]) {
    gate.need(group.every(row => row.firstMs <= row.totalMs), name + ' 首字晚于结束')
    measure(gate, name + 'First', group, 'firstMs', name === 'A1' ? { p50: 2000, p90: 3500 } : {})
    measure(gate, name + 'Total', group, 'totalMs', name === 'A1' ? { p50: 6000 } : {})
  }
}

function profile(gate, rows) {
  for (const scene of scenes) {
    const group = succeeded(rows).filter(row => row.scenario === scene)
    gate.need(group.length >= 3, scene + ' 需 ≥3 次真实剖面')
    gate.check(group.every(row => row.firstNodeMs <= row.totalMs && row.sourcesVerified === true &&
      Array.isArray(row.expectedNodes) && row.expectedNodes.length > 0 && row.expectedNodes.every(text) &&
      Array.isArray(row.receivedNodes) && sameSet(row.expectedNodes, row.receivedNodes) &&
      row.resumedInOrder === true), scene + ' 来源、节点或续传校对未通过')
    measure(gate, scene + 'First', group, 'firstNodeMs', { max: 6000 })
    measure(gate, scene + 'Total', group, 'totalMs', { p50: 45000, p90: 60000 })
  }
}

function runtime(gate, rows) {
  const deltas = []
  for (const row of rows) {
    gate.check(row.outcome === 'success' && row.purgedAfterReopen === true && row.evictedMatterRecovered === true,
      row.id + ' 同名重开或驱逐恢复未通过')
    gate.need(number(row.directMs) && number(row.separateMs) && number(row.reserveMs), row.id + ' 缺配对计时或预留往返')
    if (number(row.directMs) && number(row.separateMs)) deltas.push(row.separateMs - row.directMs)
  }
  gate.summary.deltaMs = stats(deltas)
  gate.summary.reserveMs = stats(rows.map(row => row.reserveMs))
  if (deltas.length) gate.check(gate.summary.deltaMs.p50 <= 150, '临时对象开销 P50 > 150 ms')
}

function costs(gate, record, models, matters, lookupBound) {
  const ids = list(record.dispatchedRunIds)
  gate.need(text(record.dispatchInventoryEvidence) && ids.length > 0 && sameSet(ids, models.map(row => row.id)),
    '独立派发清单与逐笔模型记录未对齐（含基线与重试）')
  gate.need(text(record.priceAndInputBoundEvidence), '缺适用费率、模型与模板输入上界依据')
  for (const row of models) {
    const u = row.usage
    const money = [row.reservedMicroCny, row.actualMicroCny].every(integer)
    if (money) gate.check(row.reservedMicroCny >= row.actualMicroCny, row.id + ' 超预留，暂停真实调用')
    gate.need(money && text(row.invoiceEvidence), row.id + ' 缺预留或实扣凭证')
    const period = pricePeriodAt(new Date(row.at + 8 * 3600_000))
    gate.need(period && row.period === period && row.priceVersion === PRICE_VERSION, row.id + ' 时段或适用价格版本待核实')
    // Even partial counters can prove the reservation is too small. Unknown cache hits use the lowest cost.
    if (object(u) && period && row.priceVersion === PRICE_VERSION && integer(row.reservedMicroCny)) {
      const knownInput = integer(u.input) ? u.input : (integer(u.cached) ? u.cached : 0)
      const knownCached = integer(u.cached) ? u.cached : knownInput
      if (knownCached <= knownInput) {
        const lower = costMicroCny(row.priceVersion, period, knownInput - knownCached, knownCached, integer(u.output) ? u.output : 0)
        gate.check(lower !== null && lower <= row.reservedMicroCny, row.id + ' 已知用量最低费超预留，暂停真实调用')
      }
    }
    const usageKnown = object(u) && [u.input, u.cached, u.output].every(integer) && u.cached <= u.input
    gate.need(usageKnown, row.id + ' usage 待核实，保留预留')
    if (usageKnown && period && row.priceVersion === PRICE_VERSION) {
      const cost = costMicroCny(row.priceVersion, period, u.input - u.cached, u.cached, u.output)
      if (integer(row.reservedMicroCny)) gate.check(cost !== null && cost <= row.reservedMicroCny, row.id + ' usage 费用超预留，暂停真实调用')
      if (money) gate.check(cost !== null && cost === row.actualMicroCny, row.id + ' usage 重算与实扣不符')
    }
    const cap = row.measure === 'probe' ? 120 : MAX_TOKENS[row.kind]
    const hasQuote = integer(row.inputBound) && integer(row.finalBodyBytes) && row.finalBodyBytes > 0 &&
      integer(row.messageCount) && row.messageCount > 0 && integer(row.maxTokens) && row.maxTokens > 0
    const bound = row.priceVersion === PRICE_VERSION && ['tool', 'json'].includes(row.format)
      ? lookupBound(row.model, row.format) : undefined
    gate.need(Boolean(bound), row.id + ' 缺当前费率下该模型及请求格式的已审定输入上界')
    if (hasQuote) gate.check(row.maxTokens === cap, row.id + ' 输出上限不符')
    if (bound && hasQuote) gate.check(row.inputBound === bound.upperBound(row.finalBodyBytes, row.messageCount),
      row.id + ' 最终发送字节与已审定输入上界不符')
    gate.need(hasQuote && number(row.upstreamMs), row.id + ' 缺最终请求报价或上游耗时')
    if (hasQuote && row.priceVersion === PRICE_VERSION && integer(row.reservedMicroCny)) {
      gate.check(row.reservedMicroCny === costMicroCny(PRICE_VERSION, 'peak', row.inputBound, 0, row.maxTokens), row.id + ' 最终请求与最高价预留不符')
      if (usageKnown) gate.check(u.input <= row.inputBound && u.output <= row.maxTokens, row.id + ' usage 超出请求上界')
    }
    const networkEvidence = [row.requestNetworkTools, row.responseNetworkUse, row.billedNetworkUse]
    gate.need(networkEvidence.every(v => typeof v === 'boolean'), row.id + ' 请求、响应、计费三方尚未证实无模型侧联网')
    gate.check(!networkEvidence.includes(true), row.id + ' 存在模型侧联网工具、响应行为或计费')
  }
  gate.summary.unobservedPeriods = ['peak', 'offPeak'].filter(period => !models.some(row => row.period === period))
  gate.summary.peakMatters = []
  const peakMatters = []
  for (const row of matters) {
    const billed = models.filter(run => run.matterId === row.matterId && run.environment === row.environment && run.scenario === row.scenario)
    const complete = billed.length && sameSet(list(row.runIds), billed.map(run => run.id)) &&
      billed.every(run => integer(run.actualMicroCny) && run.period === 'peak')
    gate.need(text(row.matterId) && complete && row.outcome === 'success' && row.fullPeakPathVerified === true,
      row.id + ' 缺峰时完整事项及含重试的逐笔费用')
    if (!complete || !row.fullPeakPathVerified || row.outcome !== 'success') continue
    const amount = billed.reduce((sum, run) => sum + run.actualMicroCny, 0)
    gate.summary.peakMatters.push({ id: row.id, microCny: amount, alert: amount >= 300_000 })
    gate.check(amount <= 200_000, row.id + ' 峰时事项费用超过 ¥0.20')
    peakMatters.push(row)
  }
  coverage(gate, peakMatters)
}

function quality(gate, record, models) {
  const product = models.filter(row => row.measure !== 'probe')
  for (const row of product) {
    gate.need(TOOL_KINDS.includes(row.kind) && ['tool', 'json'].includes(row.format) && text(row.taskId) &&
      integer(row.attempt) && row.attempt > 0, row.id + ' 缺调用种类、任务编号、模式或尝试序号')
  }
  for (const kind of TOOL_KINDS) {
    const group = product.filter(row => row.kind === kind)
    const finalMode = record.finalModes?.[kind]
    const strict = group.filter(row => row.format === 'tool')
    const selected = group.filter(row => row.format === finalMode)
    gate.need(['tool', 'json'].includes(finalMode) && strict.length > 0, kind + ' 缺最终模式或严格工具实测')
    const expected = MODEL_TOOL_DEFINITIONS[kind].name
    const passed = row => row.outcome === 'success' && row.piPath === 'PiHarness' && row.jsonValid === true &&
      row.schemaValid === true && row.businessValid === true && row.authorized === true &&
      integer(row.chunks) && row.chunks >= 2 && text(row.frameEvidence) &&
      (row.format === 'tool' ? row.forcedTool === expected && row.returnedTool === expected : row.responseFormat === 'json_object')
    const first = selected.filter(row => row.attempt === 1)
    const firstValid = first.filter(passed).length
    for (const format of ['tool', 'json']) {
      const cohort = group.filter(row => row.format === format)
      const primary = cohort.filter(row => row.attempt === 1)
      gate.summary[kind + '-' + format] = { firstValid: primary.filter(passed).length, firstTotal: primary.length,
        jsonValid: cohort.filter(row => row.jsonValid === true).length, total: cohort.length }
    }
    gate.need(first.length > 0, kind + ' 缺最终模式的首次调用')
    gate.check(selected.every(row => row.jsonValid === true), kind + ' 最终模式 JSON 合法率低于 100%')
    if (first.length) gate.check(firstValid / first.length >= .9, kind + ' 首次通过率低于 90%')
    if (finalMode === 'json') {
      const failed = strict.filter(row => !passed(row))
      gate.need(failed.length > 0 && failed.every(row => text(row.reason) &&
        selected.some(retest => retest.retestOf === row.id && retest.scenario === row.scenario &&
          retest.environment === row.environment && row.piPath === 'PiHarness' && passed(retest))),
      kind + ' 缺严格模式不兼容证据或同一路径 JSON 复测')
    }
  }
  const tasks = Map.groupBy(product, row => row.taskId)
  for (const [id, attempts] of tasks) {
    const ordered = attempts.map(row => row.attempt).sort((a, b) => a - b)
    gate.check(ordered.every((n, i) => n === i + 1) && attempts.every(row => row.kind === attempts[0].kind &&
      row.scenario === attempts[0].scenario && row.environment === attempts[0].environment), '重复或不连续的尝试 ' + id)
  }
}

function phone(gate, rows, models) {
  coverage(gate, rows)
  const delays = []
  for (const row of rows) {
    const frames = list(row.frames)
    gate.need(frames.length >= 2 && Number.isFinite(row.clientMinusServerMs) && text(row.clockEvidence),
      row.id + ' 缺时钟校准或逐帧时间')
    gate.need(models.some(run => run.id === row.runId && run.measure === 'question' && run.scenario === row.scenario &&
      run.environment === row.environment && run.outcome === 'success'), row.id + ' 缺同场景同环境 A1 实收帧')
    gate.check(row.outcome === 'success' && row.pagesSameOrigin === true && row.mainlandMobileData === true &&
      row.vpnOff === true && row.progressivePaint === true, row.id + ' 手机网络或可见内容检查未通过')
    if (frames.length >= 2 && frames.every(frame => number(frame?.clientMs))) {
      gate.check(new Set(frames.map(frame => frame.clientMs)).size > 1, row.id + ' 全部 text 帧同批到达')
    }
    for (const [i, frame] of frames.entries()) {
      if (!object(frame) || !integer(frame.seq) || !number(frame.serverMs) || !number(frame.clientMs)) {
        gate.need(false, row.id + ' 缺 text 帧序号或时间')
        continue
      }
      if (i) gate.check(frame.seq > frames[i - 1]?.seq && frame.clientMs >= frames[i - 1]?.clientMs, row.id + ' 帧序号或到达时间倒退')
      if (Number.isFinite(row.clientMinusServerMs)) {
        const delay = frame.clientMs - row.clientMinusServerMs - frame.serverMs
        delays.push(delay)
        gate.check(delay >= 0 && delay <= 1000, row.id + ' 校准后的 text 帧延迟超界')
      }
    }
  }
  gate.summary.frameDelayMs = stats(delays)
}

const reads = ['original', 'reopened', 'cursor', 'replay', 'export', 'piHistory']
function deletion(gate, deletes, restores) {
  const cases = new Set()
  for (const row of deletes) {
    gate.need(row.environment === 'production' && row.isolatedVisitor === true && ['ordinary', 'lateModel', 'lateSearch'].includes(row.variant),
      row.id + ' 需专建生产访客的删除样本')
    gate.check(row.outcome === 'success' && row.controlReadable === true && reads.every(k => row.hits?.[k] === 0), row.id + ' 删除复读或对照事项失败，阻塞上线')
    if (row.variant !== 'ordinary') gate.check(row.releasedAfterDelete === true, row.id + ' 未覆盖删除开始后放行的在途回调')
    cases.add(row.variant)
  }
  gate.need(['ordinary', 'lateModel', 'lateSearch'].every(x => cases.has(x)), '缺生产删除或在途模型/检索删除复读')
  for (const row of restores) {
    gate.need(row.environment === 'preview' && row.isolated === true, row.id + ' 需隔离预览 PITR 证据')
    gate.check(row.outcome === 'success' && row.earlyDenied === true && row.missingMarkerDenied === true &&
      row.validPointProtected === true, row.id + ' PITR 隔离或保留版本核验失败')
  }
}

export function verify(input, lookupBound = liveInputBound) {
  const record = object(input) ? input : {}
  const release = section()
  release.need(typeof record.commit === 'string' && /^[a-f\d]{40}$/u.test(record.commit) && text(record.configVersion), '缺冻结提交 SHA 或配置版本')
  release.need(record.t13?.commit === record.commit && text(record.t13?.technicalEvidence) && text(record.t13?.humanEvidence) &&
    text(record.deploymentApproval), '缺同提交 T13 技术与人工验收，或部署者版本、凭据及余额确认')
  for (const scene of scenes) {
    release.need(['01','02','07','08','04'].every(id => text(record.pathEvidence?.[scene]?.[id])), scene + ' 十条路径中的五条尚待关联证据')
  }
  const rows = list(record.samples)
  release.need(Array.isArray(record.samples) && rows.every(row => types.includes(row?.type)), '未知记录类型或 samples 不是数组')
  release.need(rows.every(row => ['live','deployed','fake','replay'].includes(row?.source)), '有记录未标来源')
  const rowIds = rows.map(row => row?.id)
  release.check(new Set(rowIds).size === rowIds.length, '样本编号重复')
  const gates = Object.fromEntries(Array.from({ length: 8 }, (_, i) => ['P' + (i + 1), section()]))
  const get = (key, type) => evidenceRows(gates[key], record, type)
  search(gates.P1, get('P1', 'search'))
  firstQuestion(gates.P2, get('P2', 'model'))
  profile(gates.P3, get('P3', 'profile'))
  runtime(gates.P4, get('P4', 'runtime'))
  const models = get('P5', 'model')
  gates.P5.need(models.every(row => row.model === 'deepseek-flash'), '有记录缺少 deepseek-flash 模型标识')
  costs(gates.P5, record, models, get('P5', 'matterCost'), lookupBound)
  quality(gates.P6, record, get('P6', 'model'))
  phone(gates.P7, get('P7', 'phone'), models)
  deletion(gates.P8, get('P8', 'delete'), get('P8', 'pitr'))
  const checks = Object.fromEntries(Object.entries({ release, ...gates }).map(([k, gate]) => [k, gate.result()]))
  const statuses = Object.values(checks).map(c => c.status)
  return { status: statuses.includes('FAIL') ? 'FAIL' : statuses.includes('PENDING') ? 'PENDING' : 'PASS', checks }
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 3) throw Error('用法：node scripts/verify-upstreams/check.mjs 记录文件.json')
    const result = verify(JSON.parse(readFileSync(process.argv[2], 'utf8')))
    console.log(JSON.stringify(result, null, 2))
    process.exitCode = result.status === 'PASS' ? 0 : 1
  } catch (error) {
    console.error(error instanceof SyntaxError ? '记录文件不是有效 JSON' : error.message)
    process.exitCode = 2
  }
}
