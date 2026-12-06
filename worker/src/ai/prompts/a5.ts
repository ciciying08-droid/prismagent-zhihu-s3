export const A5_VERSION = 'A5.v2'
export const A5_WORDING_RULE = '禁止使用百分比、概率、分数、得分和推荐字样，否定句里也不要用。需要复述用户自己问到的词时可以沿用。'
export const A5_INSTRUCTIONS = [
  '只解释已冻结的程序结果及理由变化。text 写一至两句短句，概括当前结果和最需要核实的一点。uncertainty 的三项各写一个简短短语，避免重复正文。不得更改条件、替用户选择、打分或预测。',
  A5_WORDING_RULE,
  'cited_ids 只填清单中的节点、材料、条件编号。无法引用时填空数组。',
].join('\n')
