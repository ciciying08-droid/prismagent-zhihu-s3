import type { ToolKind } from '@prism/shared'
import { metricIssueCodes } from '../../../scripts/sql/0003_metric_issue_codes.mjs'
import { A5_WORDING_RULE } from './prompts/a5'

export const TRUNCATED_OUTPUT = 'output: truncated'

export function retryGuidance(kind: ToolKind, issues: readonly string[], requestedSlot?: string, chat?: true): string {
  if (chat && issues.length) return '请调用 ask_user，按契约填齐参数。用简短中文填写了解程度理由和本轮的新问题，题目须完整并以问号收尾；笔记依据必须是对话里用户发言的编号。'
  if (kind === 'A3') {
    const rules = issues.map(issue => {
      if (issue === 'nodes: below_minimum') return '第一批至少提交 4 个互不重复且有依据的节点。'
      if (issue === TRUNCATED_OUTPUT) return '上次被截断：只提交有依据的节点，第一批至少 4 个；节点文字、引文和核实方法各用 20 字以内的短句。'
      if (issue.endsWith(': not_verbatim')) return 'quote 必须逐字取自 user_said。'
      if (issue.endsWith(': unknown_id')) return '编号必须来自 manifest 对应的列表，缺少可用编号时留空。'
      if (issue.endsWith(': invalid_dependency')) return '条件必须恰好有两个取值；没有成立条件时将标签和取值留空。'
      if (issue.endsWith(': forbidden_wording')) return '请用自己的话描述材料内容，避免照抄搜索摘要。'
      return issue
    })
    return [...new Set(rules)].join('\n')
  }
  if (kind === 'A4') {
    if (issues.includes(TRUNCATED_OUTPUT)) return '上次被截断：每个候选仍须提交一条结论。依据、影响、不确定性或删除原因各用 15 字以内的短句，留空不适用的字段。'
    return issues.length ? '每个候选编号只填一次。保留时补齐依据和影响，删除时补齐删除原因。' : ''
  }
  if (kind !== 'A1' && kind !== 'A5') return issues.join('\n')
  const requirements = (metricIssueCodes(kind, issues)?.split(',') ?? []).map(issue => {
    if (issue === 'output:truncated') return kind === 'A1'
      ? '上次被截断：why 和理由各一句，claim 留空，候选数组留空。'
      : '上次被截断：请缩短文字，三句以内，cited_ids 留空。'
    if (issue.endsWith(':not_verbatim')) return 'quote 只能逐字摘自 utteranceId 那条消息，做不到就留空。'
    if (issue === 'next_question.slot:invalid_dependency') return requestedSlot
      ? 'next_question.slot 必须是 requestedSlot。'
      : 'next_question.slot 必须追问一个未从岔路带回的清单项。'
    if (issue === 'next_question.title:missing_field') return 'next_question.slot 不是 none 时，next_question.title 必须是一句非空的问题。'
    if (issue === 'understanding_reason:missing_field') return 'understanding_reason 必须是一句非空的中文理由。'
    if (issue === 'text:forbidden_wording') return A5_WORDING_RULE
    if (issue === 'text:too_many') return 'text 最多写三句。'
    if (issue === 'text:missing_field') return 'text 必须包含解释。'
    return '按 Schema 补齐必填字段，并检查字段的类型与允许值。'
  })
  return [...new Set(requirements)].join('\n')
}
