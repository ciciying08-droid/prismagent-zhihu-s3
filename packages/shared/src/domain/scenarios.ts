import type { OfflineCondition as Condition, Metric, Question, OfflineReason as Reason, Scenario, ScenarioGuide } from './types.ts'

// Scripted upstream for the offline demo and local fake. Live assessments come from A1.
export function demoUnderstanding(previous: number, answer: string, coreAnswered: boolean) {
  if (/推翻|说反了|自相矛盾|撤回刚才/.test(answer))
    return { understanding: Math.max(0, previous - 25), understanding_reason: '本轮改变了先前的说法，需要重新确认。', enough: false }
  if (/不确定|说不清|也许吧|什么都可以|还想梳理一下/.test(answer))
    return { understanding: Math.max(0, previous - 12), understanding_reason: '本轮回答仍有不确定之处，需要进一步澄清。', enough: false }
  if (!answer || /^(暂时)?跳过$/.test(answer))
    return { understanding: previous, understanding_reason: '本轮没有补充新的信息。', enough: coreAnswered }
  return { understanding: Math.min(100, previous + 16), enough: coreAnswered,
    understanding_reason: coreAnswered ? '已能说明当前处境、备选方向、理由和限制。' : '已了解本轮提供的信息，还需补充决定的背景。' }
}

export const topicQuestion: Question = {
  slot: 'topic', title: '你现在正在决定什么事？', why: '先确定这次要讨论的决定。', choices: [],
}

function makeGuide(id: Scenario): ScenarioGuide {
  const study = id === 'research'
  const prompt = study
    ? '我在问卷和公开数据两个选题间犹豫，八周后要交初稿'
    : '我想从运营转产品，同事说内部转岗时有人带'
  const routeTexts = study
    ? ['做问卷，直接收集同学的回答', '用公开数据回答已有问题']
    : ['争取内部转到产品岗', '留在运营岗，先做产品协作项目']
  const routes = routeTexts.map((text, index) => ({ id: 'n' + index, text }))
  const conditions: Condition[] = [
    {
      id: 'access',
      label: study ? '样本渠道' : '带教安排',
      values: study ? ['已有招募渠道', '尚无招募渠道'] : ['已安排带教', '尚无带教安排'],
      verified: null,
    },
    {
      id: 'fields',
      label: study ? '数据字段' : '跨岗实践',
      values: study ? ['关键字段齐全', '关键字段缺失'] : ['可以参与项目', '暂时无法参与'],
      verified: null,
    },
  ]
  const questions: Question[] = [
    {
      slot: 'routes',
      title: '你想把哪几条路放在一起比较？',
      why: '确定比较对象，后面的条件才能对应到具体的路。',
      choices: [...routes.map((r) => r.text), '我还想梳理一下选项'],
      multi: true,
      alone: ['我还想梳理一下选项'],
    },
    {
      slot: 'lean',
      title: '此刻，你稍微倾向哪条路？',
      why: '保留你最初的想法，之后可以回看哪些事实改变了它。',
      choices: [...routes.map((r) => r.text), '暂时没有倾向'],
    },
    {
      slot: 'reason',
      title: '是什么让你这样想？',
      why: '把自己的理由和听来的经验分开，才能在认知剖面上逐条核对。',
      choices: study
        ? ['我比较熟悉问卷设计', '我想先用现成数据验证问题']
        : ['我喜欢梳理用户需求', '我想先弄清带教是否落实'],
    },
    {
      slot: 'limit',
      title: '目前最需要核实的条件是什么？',
      why: '这个条件会进入岔路，让你看到它改变时各条路会怎样。',
      choices: conditions.map((c) => c.label),
    },
    {
      slot: 'deadline',
      title: '你给自己留了多长时间？',
      why: '期限决定哪些步骤还来得及试。',
      choices: study ? ['八周后交初稿', '时间可以调整'] : ['下季度前决定', '还没有硬期限'],
    },
    {
      slot: 'experience',
      title: '你参考了谁的经验？',
      why: '经验发生的团队和时间，会影响它是否适合你。',
      choices: study
        ? ['导师的建议', '往届同学的做法', '主要是我自己的观察']
        : ['同事的转岗经历', '目标团队的回复', '主要是我自己的观察'],
    },
  ]
  const results = [
    {
      route: 'n0',
      condition: 'access',
      yes: study
        ? '可以开始小范围试填，回收情况仍需观察。'
        : '带教前提成立，可进一步核对频率与职责。',
      no: study ? '招募前提不成立，需要先找到样本入口。' : '带教前提不成立，需确认谁能提供反馈。',
    },
    {
      route: 'n1',
      condition: 'fields',
      yes: study
        ? '可以用样本文件试跑分析，再核对缺失值。'
        : '可以先承担一个具体需求，观察是否适合。',
      no: study
        ? '现有字段无法回答原问题，需缩小问题或补充资料。'
        : '实践入口尚未落实，需要与项目负责人核实。',
    },
  ]
  // V1：每条路的理由，挂到条件上（模型随认知剖面一起给出对应关系；这里是样例）。
  const reasons: Reason[] = study
    ? [
        { id: 'r1', route: 'n0', source: 'user', text: '能联系到足够的受访者', links: [{ condition: 'access', value: 0 }] },
        { id: 'r2', route: 'n0', source: 'node', text: '八周内能完成采集、分析和写作', links: [], check: 'weeks' },
        { id: 'r3', route: 'n0', source: 'node', text: '同学愿意认真填写', links: [] },
        { id: 'r4', route: 'n1', source: 'user', text: '公开数据里有需要的字段', links: [{ condition: 'fields', value: 0 }] },
        { id: 'r5', route: 'n1', source: 'node', text: '八周内能完成清洗、分析和写作', links: [], check: 'weeks' },
      ]
    : [
        { id: 'r1', route: 'n0', source: 'user', text: '有人带，上手会快', links: [{ condition: 'access', value: 0 }] },
        { id: 'r2', route: 'n0', source: 'node', text: '带教能覆盖上手期', links: [], check: 'weeks' },
        { id: 'r3', route: 'n0', source: 'node', text: '原团队是否放人', links: [] },
        { id: 'r4', route: 'n1', source: 'user', text: '能在现岗位接触产品工作', links: [{ condition: 'fields', value: 0 }] },
        { id: 'r5', route: 'n1', source: 'node', text: '协作项目能否接触需求决策', links: [] },
      ]
  // V9：可行性检查用到的周数。固定条件不能拖动。
  const metrics: Metric[] = study
    ? [
        { id: 'collect', label: '采集数据', min: 0, max: 8, hint: '发放问卷或下载、整理数据需要的周数' },
        { id: 'analyze', label: '分析', min: 0, max: 8, hint: '清洗和分析需要的周数' },
        { id: 'write', label: '写作', min: 0, max: 8, hint: '写出初稿需要的周数' },
        { id: 'deadline', label: '交初稿期限', min: 0, max: 8, fixed: 8, hint: '你说过八周后要交初稿' },
      ]
    : [
        { id: 'mentor', label: '带教能持续', min: 0, max: 20, hint: '目标团队能安排人带你的周数' },
        { id: 'ramp', label: '预计上手周期', min: 0, max: 20, fixed: 8, hint: '按岗位要求估计的上手时间' },
      ]
  return {
    id,
    label: study ? '升学与科研方案选择' : '职业方向选择 · 年轻职场人',
    prompt,
    routes,
    conditions,
    questions,
    results,
    reasons,
    metrics,
    feasible: study
      ? {
          kind: 'deadline',
          parts: ['collect', 'analyze', 'write'],
          limit: 'deadline',
          extra: [
            { route: 'n0', condition: 'access', value: 1, metric: 'collect', weeks: 2 },
            { route: 'n1', condition: 'fields', value: 1, metric: 'analyze', weeks: 2 },
          ],
        }
      : { kind: 'cover', have: 'mentor', need: 'ramp' },
    routeHints: study
      ? { n0: '自己收集一手数据', n1: '用现成数据回答' }
      : { n0: '下季度内', n1: '先做协作项目' },
  }
}
export const scenarioGuides = { research: makeGuide('research'), career: makeGuide('career') }
