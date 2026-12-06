import { describe, expect, test } from 'vitest'
import {
  changes,
  judge,
  sampleOption,
  pinStatus,
  recordSeenValues,
  labFromBoard,
  planLabCarry,
  allocateConfiguredRows,
  V2LabCarry,
  V2LabMakePin,
  known,
  progress,
  canGenerateBoard,
  missingCoreSlots,
  limitUnderstanding,
  scenarioGuides,
  V2ProfileCategories,
  V2ProfileChecklist,
  V2ProfileSuggestions,
  weeks,
  fallbackQuestion,
  slots,
  type OfflineClue as Clue,
  type OfflineCondition as Condition,
  type OfflineMatter as Matter,
  type OfflineReason as Reason,
  type ScenarioGuide,
} from '../src/domain/index.ts'

/** 仅测试用的最小 Matter；字段按 web 现有形状补全。 */
function matter(overrides: Partial<Matter> = {}): Matter {
  return {
    id: 'm1',
    seq: 1,
    topicRevision: 1,
    topic: '要不要换工作',
    scenario: 'career',
    updated: 0,
    draft: true,
    known: {},
    profiles: [],
    dialogue: [],
    messages: [],
    allowance: 20,
    loss: '',
    clues: [],
    cursor: 0,
    generating: false,
    status: '',
    routes: [],
    conditions: [],
    facts: {},
    labReady: false,
    values: {},
    metrics: {},
    reasons: [],
    seen: [],
    pins: [],
    corrections: [],
    audit: [],
    references: [],
    versionCount: 0,
    returnFromLab: false,
    boardCarry: [],
    ...overrides,
  }
}

function guide(feasible: ScenarioGuide['feasible'], metrics: ScenarioGuide['metrics'] = []): ScenarioGuide {
  return {
    id: 'career',
    label: '职业',
    prompt: '',
    routes: [],
    conditions: [],
    questions: [],
    results: [],
    reasons: [],
    metrics,
    feasible,
    routeHints: {},
  }
}

const cond: Condition = { id: 'c1', label: '有带教', values: ['没有', '有'], verified: null }

describe('T02 共享规则向量', () => {
  test('weeks：cover 覆盖/缺口/未填三种结果稳定', () => {
    const s = guide({ kind: 'cover', have: 'mentor', need: 'ramp' }, [
      { id: 'mentor', label: '带教', min: 0, max: 12, hint: '' },
      { id: 'ramp', label: '上手', min: 0, max: 12, fixed: 4, hint: '' },
    ])
    const m = matter()
    expect(weeks(m, s, 'r1', {}, { mentor: 6 })).toMatchObject({ state: 'yes' })
    expect(weeks(m, s, 'r1', {}, { mentor: 2 })).toMatchObject({ state: 'no', text: expect.stringContaining('缺口 2 周') })
    expect(weeks(m, s, 'r1', {}, {})).toMatchObject({ state: 'unknown' })
  })

  test('weeks：deadline 合计与额外周数', () => {
    const s = guide(
      { kind: 'deadline', parts: ['a', 'b'], limit: 'deadline', extra: [{ route: 'r1', condition: 'c1', value: 1, metric: 'b', weeks: 4 }] },
      [
        { id: 'a', label: '收集', min: 0, max: 12, hint: '' },
        { id: 'b', label: '分析', min: 0, max: 12, hint: '' },
        { id: 'deadline', label: '期限', min: 0, max: 12, fixed: 8, hint: '' },
      ],
    )
    s.conditions = [cond]
    const m = matter({ conditions: [{ ...cond }], values: { c1: 0 } })
    expect(weeks(m, s, 'r1', { c1: 0 }, { a: 2, b: 3 })).toMatchObject({ state: 'yes' })
    expect(weeks(m, s, 'r1', { c1: 1 }, { a: 2, b: 3 })).toMatchObject({ state: 'no' })
    expect(weeks(m, s, 'r1', { c1: 0 }, { a: 2 })).toMatchObject({ state: 'unknown' })
  })

  test('judge：理由是成立/不成立/未知，更正后撤销回到原值', () => {
    const s = guide({ kind: 'cover', have: 'mentor', need: 'ramp' }, [
      { id: 'mentor', label: '带教', min: 0, max: 12, hint: '' },
      { id: 'ramp', label: '上手', min: 0, max: 12, fixed: 4, hint: '' },
    ])
    const reason: Reason = { id: 'r1', text: '有人带更快', route: 'n0', source: 'user', links: [{ condition: 'c1', value: 1 }] }
    const base = {
      routes: [{ id: 'n0', text: '换工作' }],
      conditions: [{ ...cond }],
      reasons: [reason],
    }
    const withValue = (m: Matter, id: string, value: number): Matter => ({
      ...m,
      values: { ...m.values, [id]: value },
    })
    const original = withValue(matter({ ...base }), 'c1', 1)
    const before = judge(original, s)[0].reasons[0]
    expect(before.state).toBe('yes')
    // 更正为“没有带教”（correct）→ 不成立
    const corrected = withValue(original, 'c1', 0)
    expect(judge(corrected, s)[0].reasons[0].state).toBe('no')
    // 撤销（undo）回到 1 → 与更正前同值（命令层持久化由 T04a 负责，这里锁纯函数同值）
    const undone = withValue(corrected, 'c1', 1)
    expect(judge(undone, s)[0].reasons[0]).toEqual(before)
    // 挂条件但未核实 → state 仍是按取值算出的 no，但 basis 标“假设”，并给出核实提示
    const unverified = judge(
      { ...withValue(original, 'c1', 0), conditions: [{ ...cond, verified: null }] },
      s,
    )[0]
    expect(unverified.reasons[0].state).toBe('no')
    expect(unverified.reasons[0].basis).toBe('假设')
    expect(unverified.verify.length).toBeGreaterThan(0)
    // 已核实 → basis 标“已核实”
    const verified = judge(
      { ...withValue(original, 'c1', 1), conditions: [{ ...cond, verified: 1 }] },
      s,
    )[0]
    expect(verified.reasons[0].basis).toBe('已核实')
  })

  test('AT06 核心四项包括明确答没有、不确定和匹配的一条长期限制', () => {
    const m = matter({ known: { topic: '换工作', routes: '甲或乙', reason: '不确定' },
      profiles: [{ id: 'p1', category: 'constraints', text: '没有' }] })
    const facts = known(m)
    expect(V2ProfileChecklist(m).limit).toBe('没有')
    expect(missingCoreSlots(facts)).toEqual([])
    expect(canGenerateBoard({ ...m, understanding: 60 })).toBe(true)
    expect(canGenerateBoard({ ...m, understanding: 59 })).toBe(false)
    for (const slot of ['topic', 'routes', 'reason', 'limit']) {
      const incomplete = { ...facts, [slot]: ' ' }
      expect(missingCoreSlots(incomplete)).toEqual([slot])
      expect(canGenerateBoard({ ...m, known: incomplete, understanding: 60 })).toBe(slot !== 'routes')
    }
  })

  test('AT06 旧事项默认 0 分，首轮及以后最多涨 20，下降不限', () => {
    expect(progress(matter({ known: { topic: '方向', routes: '甲或乙' } }))).toBe(0)
    expect(progress({ understanding: 37 })).toBe(37)
    expect(limitUnderstanding(0, 99)).toBe(20)
    expect(limitUnderstanding(20, 90)).toBe(40)
    expect(limitUnderstanding(96, 100)).toBe(100)
    expect(limitUnderstanding(96, 0)).toBe(0)
  })

  test('V2ProfileSuggestions：关键词命中最多 5 条且去重', () => {
    const profiles = [
      { id: 'a', text: '我想转行做产品经理', created: 0, updated: 0 },
      { id: 'b', text: '我更喜欢和人打交道', created: 0, updated: 0 },
      { id: 'c', text: '目前在准备考研', created: 0, updated: 0 },
    ]
    const ids = V2ProfileSuggestions(profiles, '想转行做产品经理还是继续读研')
    expect(ids.length).toBeLessThanOrEqual(5)
    expect(ids).toContain('a')
    expect(new Set(ids).size).toBe(ids.length)
    expect(V2ProfileCategories.map((c) => c.id)).toContain('constraints')
  })

  test('changes：只输出真正变化的理由/条件', () => {
    const a = { stance: '', confidence: '', next: '', reasons: [{ id: 'r1', text: '甲' }], conditions: [{ id: 'c1', text: '旧' }] }
    const b = { stance: '', confidence: '', next: '', reasons: [{ id: 'r1', text: '乙' }], conditions: [{ id: 'c1', text: '旧' }] }
    const diff = changes(a, b)
    expect(diff).toHaveLength(1)
    expect(diff[0]).toMatchObject({ name: '理由', kind: '变化', left: '甲', right: '乙' })
  })

  test('两场景固定向量：career cover / research deadline', () => {
    // 真实场景配置 + 固定输入，锁定到文案；前后端同值。
    const career = scenarioGuides.career
    const careerMatter = matter({
      scenario: 'career',
      routes: career.routes.map((r) => ({ ...r })),
      conditions: career.conditions.map((c) => ({ ...c, verified: null })),
      reasons: career.reasons?.map((r) => ({ ...r })) ?? [],
      values: { access: 0, fields: 0 },
    })
    expect(weeks(careerMatter, career, 'n0', { access: 0, fields: 0 }, { mentor: 4 })).toMatchObject({
      state: 'no',
      text: '带教 4 周，上手约 8 周，缺口 4 周',
    })
    expect(weeks(careerMatter, career, 'n0', { access: 0, fields: 0 }, { mentor: 8 })).toMatchObject({
      state: 'yes',
      text: '带教 8 周，能覆盖约 8 周的上手期',
    })

    const research = scenarioGuides.research
    const researchMatter = matter({
      scenario: 'research',
      routes: research.routes.map((r) => ({ ...r })),
      conditions: research.conditions.map((c) => ({ ...c, verified: null })),
      reasons: research.reasons?.map((r) => ({ ...r })) ?? [],
      values: { access: 0, fields: 0 },
    })
    expect(
      weeks(researchMatter, research, 'n0', { access: 0, fields: 0 }, { collect: 3, analyze: 2, write: 2 }),
    ).toMatchObject({ state: 'yes', text: '合计 7 周，在 8 周期限内' })
    // fields=1 时 n1 额外 +2 周 → 9 周，超出 8 周
    expect(
      weeks(researchMatter, research, 'n1', { access: 0, fields: 1 }, { collect: 3, analyze: 2, write: 2 }),
    ).toMatchObject({ state: 'no' })

    const plans = judge(researchMatter, research, { access: 0, fields: 0 }, { collect: 3, analyze: 2, write: 2 })
    const byId = Object.fromEntries(plans.flatMap((p) => p.reasons).map((r) => [r.id, r]))
    expect(byId.r1.state).toBe('yes')
    expect(byId.r2.state).toBe('yes')
    expect(byId.r3.state).toBe('unknown')
    expect(byId.r4.state).toBe('yes')
  })

  test('剖面两种带回保留自定义选项、修订号和已保存状态', () => {
    const clue: Clue = {
      id: 'n', condition: 'interview', conditionRevision: 7, conditionLabel: '访谈时段',
      conditionOptions: ['课前', '课后'], text: '需要访谈', quote: '', links: [], materials: [],
      kind: '可能原因', depth: '中层', status: '已认可', picked: true,
    }
    const expected = [{ id: 'interview', label: '访谈时段', values: ['课前', '课后'], verified: null, revision: 7 }]
    const fromBoard = matter({ clues: [clue], draft: false })
    const firstCarry = structuredClone(fromBoard)
    const activeCarry = matter({ clues: [clue], labReady: true, draft: false, routes: scenarioGuides.research.routes })
    labFromBoard(fromBoard, scenarioGuides.research)
    V2LabCarry(firstCarry, scenarioGuides.research)
    V2LabCarry(activeCarry, scenarioGuides.research)
    for (const m of [fromBoard, firstCarry, activeCarry]) {
      expect((m.setup ?? m).conditions).toEqual(expected)
      expect(m.draft).toBe(false)
    }
    expect(fromBoard.conditions).toEqual([])
  expect(firstCarry.conditions).toEqual([])
  expect(activeCarry.values).toEqual({ interview: null })
  })

  test('科研条件未填时，实时规则与冻结快照给出相同理由状态', () => {
    const s = scenarioGuides.research
    const m = matter({
      scenario: 'research', labReady: true, routes: s.routes, conditions: s.conditions, reasons: s.reasons,
      values: { access: null, fields: null },
    })
    const stateOf = (plans: ReturnType<typeof judge>, id: string) =>
      plans.flatMap(plan => plan.reasons).find(reason => reason.id === id)?.state
    const plans = judge(m, s)
    const pin = V2LabMakePin(m, s, '未填条件')
    const { review } = pin as typeof pin & { review: ReturnType<typeof judge> }
    for (const id of ['r1', 'r4']) {
      expect(stateOf(plans, id)).toBe('unknown')
      expect(stateOf(pin.plans!, id)).toBe('unknown')
      expect(stateOf(review, id)).toBe('unknown')
    }
  })

  test('科研工期按选项文字匹配附加周数，8 周恰好满足期限', () => {
    const s = scenarioGuides.research
    const m = matter({
      scenario: 'research',
      conditions: s.conditions.map(c => c.id === 'fields' ? { ...c, values: [c.values[1], c.values[0]] } : c),
      values: { access: 0, fields: 1 },
    })
    expect(weeks(m, s, 'n1', m.values, { collect: 3, analyze: 2, write: 2 })).toMatchObject({
      state: 'yes', text: '合计 7 周，在 8 周期限内',
    })
    expect(weeks(m, s, 'n1', m.values, { collect: 3, analyze: 2, write: 3 })).toMatchObject({
      state: 'yes', text: '合计 8 周，在 8 周期限内',
    })
  })

  test('两场景配置存在且关键结构完整', () => {
    for (const key of ['career', 'research'] as const) {
      const s = scenarioGuides[key]
      expect(s.routes.length).toBeGreaterThanOrEqual(2)
      expect(s.conditions.length).toBeGreaterThanOrEqual(1)
      expect(s.metrics.length).toBeGreaterThanOrEqual(1)
      expect(s.feasible.kind === 'cover' || s.feasible.kind === 'deadline').toBe(true)
      expect(s.routeHints && Object.keys(s.routeHints).length).toBeGreaterThan(0)
    }
  })
})

test('移出岔路的前提用权威事实，无取值时整条理由未知，撤销后全部解绑', () => {
  const s = scenarioGuides.research
  const active = {...s.conditions[0], verified:0}
  const external = {...s.conditions[1], ref:'ref', verified:1}
  const m = matter({
    routes:s.routes, conditions:[active], values:{}, references:[{id:'ref',version:'v',label:'旧判断',conditions:[],reasons:[]}],
    reasons:[{id:'why', text:'两个前提', route:s.routes[0].id, source:'user',
      links:[{condition:active.id,value:0},{condition:external.id,value:1}]}],
    facts:{[external.id]:external},
  })
  expect(judge(m,s)[0].reasons[0]).toMatchObject({state:'yes',basis:'已核实'})
  m.facts[external.id] = {...external, verified:0}
  expect(judge(m,s)[0].reasons[0].state).toBe('no')
  delete m.facts[external.id]
  expect(judge(m,s)[0].reasons[0]).toMatchObject({state:'unknown',basis:'缺少取值'})
  m.facts[external.id] = external
  m.references = []
  expect(judge(m,s)[0].reasons[0]).toMatchObject({state:'unknown',basis:'缺少取值'})
  m.reasons[0].links = []
  expect(judge(m,s)[0].reasons[0]).toMatchObject({state:'unknown',basis:''})
})

test('样例解释优先采用核实值，额外周数的前提为空时即使周数齐全仍未知', () => {
  const s = scenarioGuides.research
  const m = matter({conditions:s.conditions.map(c=>({...c})), values:{access:1,fields:1}})
  m.conditions[0].verified = 0
  expect(sampleOption(m,s,'access',m.values)).toBe(0)
  expect(weeks(m,s,'n0',m.values,{collect:3,analyze:2,write:2})).toMatchObject({state:'yes'})
  expect(weeks(m,s,'n1',{...m.values,fields:null},{collect:3,analyze:2,write:2})).toMatchObject({state:'unknown'})
})

test('未确认的工作台不会记录地图进度', () => {
  const m = matter({ labReady:false })
  recordSeenValues(m)
  expect(m.seen).toEqual([])
})

test('快照资格汇总未入岔路的权威事实，且撤权优先', () => {
  const s = scenarioGuides.research
  const [a,b] = s.conditions
  const m = matter({routes:structuredClone(s.routes), conditions:[a], reasons:structuredClone(s.reasons), values:{[a.id]:0}})
  const source = V2LabMakePin(m,s,'原情景')
  expect(pinStatus(m,source)).toBe('')
  m.facts[b.id] = {...b,verified:1}
  expect(pinStatus(m,source)).toBe('基于旧条件')
  const updated = V2LabMakePin(m,s,'重算',source.id)
  expect(updated.conditions).toContainEqual(m.facts[b.id])
  expect(updated.controlValues?.[b.id]).toBe(1)
  expect(updated.results[1].lines.map(line => line.id)).toContain(b.id)
  m.facts[a.id] = {...a,verified:1}
  m.conditions = []
  expect(pinStatus(m,source)).toBe('基于旧条件')
  source.refs.push('撤回的引用')
  expect(pinStatus(m,source)).toBe('引用已撤销')
})

test('派生快照沿用来源路线、理由和变量规则，冻结的路线对象独立', () => {
  const s = scenarioGuides.research
  const [a,b] = s.conditions
  const m = matter({routes:structuredClone(s.routes), conditions:[a,b], reasons:structuredClone(s.reasons),
    values:{[a.id]:0,[b.id]:0}, metrics:{collect:2,analyze:2,write:2}, labV2:{
      custom:[{id:'custom/v',custom:true,kind:'number',label:'访谈时间',hint:'',min:0,max:8,initial:2,
        rule:{routeIds:[s.routes[0].id],operator:'min',target:1}}],
      values:{'custom/v':3},baseline:{},
    }})
  const source = V2LabMakePin(m,s,'原情景')
  m.routes[0].text = '改标题'
  for (const rows of [source.results, source.plans!, source.review!]) expect(rows[0].route.text).toBe(s.routes[0].text)
  m.routes = [{id:'later',text:'另一路线'}]
  m.reasons = []
  m.labV2!.values['custom/v'] = 0
  m.facts[b.id] = {...b,verified:1}
  const derived = V2LabMakePin(m,s,'重算',source.id)
  expect(derived.review![0].route).toEqual(s.routes[0])
  expect(derived.review![0].reasons).toContainEqual(expect.objectContaining({id:'custom/v',state:'yes'}))
  expect(derived.plans![0].reasons).toContainEqual(expect.objectContaining({id:'r1',state:'yes'}))
  expect(derived.controlValues?.['custom/v']).toBe(3)
})

test('草稿、首次与追加带回执行同一去重和容量规则，理由只用实际接纳的节点', () => {
  const s = scenarioGuides.research
  const clue = (index: number, kind: Clue['kind']): Clue => ({
    id:(kind === '可选方向' ? 'road' : 'node') + index,
    text:(kind === '可选方向' ? '路' : '条件') + (index === 1 ? 0 : index), kind, depth:'中层',
    quote:'', links:kind === '可选方向' ? [] : [index === 1 ? 'rejected' : 'why'], materials:[],
    status:'已认可', picked:true,
    ...kind === '可选方向' ? {} : {condition:'custom-' + index,conditionOptions:['可','否']},
  })
  const clues = [
    ...Array.from({length:5}, (_,index)=>clue(index,'可选方向')),
    ...Array.from({length:10}, (_,index)=>clue(index,'可能原因')),
  ]
  const reasons: Reason[] = [
    {id:'why',text:'理由',route:'road0',source:'user',links:[]},
    {id:'rejected',text:'被去重的前提',route:'road0',source:'user',links:[]},
  ]
  const initial = matter({clues, reasons})
  const before = structuredClone(initial)
  const planned = planLabCarry(initial,s)
  expect(initial).toEqual(before)
  expect(planned.conditions[0].revision).toBeUndefined()
  expect(planned.reasons).toEqual([
    {...reasons[0],links:planned.conditions.map(c=>({condition:c.id,value:0}))},
    reasons[1],
  ])
  const prepared = matter({clues,reasons:structuredClone(reasons),setup:{routes:[],conditions:[]}})
  const active = matter({clues,reasons:structuredClone(reasons),labReady:true})
  labFromBoard(initial,s)
  V2LabCarry(prepared,s)
  V2LabCarry(active,s)
  const expected = {routes:planned.routes,conditions:planned.conditions}
  expect(initial.setup).toEqual(expected)
  expect(prepared.setup).toEqual(expected)
  expect(active.routes).toHaveLength(3)
  expect(active.conditions).toHaveLength(8)
  expect(active.routes.map(r=>r.id)).toEqual(['road0','road2','road3'])
  expect(active.conditions.map(c=>c.id)).toEqual(['custom-0','custom-2','custom-3','custom-4','custom-5','custom-6','custom-7','custom-8'])
  expect(active.boardCarry).toEqual([...active.routes,...active.conditions].map(c=>c.id))
  expect(active.reasons).toEqual(planned.reasons)
  active.reasons[0] = {...active.reasons[0],links:[],revision:2}
  V2LabCarry(active,s)
  expect(active.reasons[0].links).toEqual([])
})

test('配置分配保留真实来源，为每个新项独立分配 UUIDv7', () => {
  const rows = [{id:'known',text:'候选'}, {id:'temporary-1',text:'新增一'}, {id:'temporary-2',text:'新增二'}]
  const configured = allocateConfiguredRows(rows,id=>id==='known'?'known-source':undefined)
  expect(configured[0].id).toBe('known-source')
  expect(configured.slice(1).every(row=>/^[a-f\d-]{14}7/.test(row.id))).toBe(true)
  expect(new Set(configured.map(row=>row.id)).size).toBe(3)
  expect(()=>allocateConfiguredRows([rows[0],rows[0]],()=>undefined)).toThrow()
  expect(()=>allocateConfiguredRows(rows,()=> 'one-persisted-source')).toThrow()
})

test('通用回退保留现有路线原话，说明所缺信息并省略长原题', () => {
  const topic = '这是一个需要和团队讨论、还要考虑时间限制及可用资源的长期协作事项'
  expect(fallbackQuestion(topic, { routes: '先试一个月 / 暂时继续原有安排' }, 'lean')).toEqual({
    slot: 'lean', title: '你目前倾向哪个选项，或者还没有倾向？',
    why: `还缺「${slots.lean}」。可以直接用自己的话写。`,
    options: [{ text: '先试一个月', alone: false }, { text: '暂时继续原有安排', alone: false }], multi: true,
  })
})
