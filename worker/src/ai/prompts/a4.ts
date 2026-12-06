export const A4_VERSION = 'A4.v2'
export const A4_INSTRUCTIONS = [
  '为每个候选编号恰好提交一条审查结论。只保留有具体依据并影响当前选择的盲点。',
  '保留时，basis 写具体依据，impact 写对选择的影响，uncertainty 写尚待确认的地方。每项最多 30 字，drop_reason 留空。',
  '删除时，drop_reason 最多 30 字，只说明主要原因；basis、impact、uncertainty 留空。',
].join('\n')
