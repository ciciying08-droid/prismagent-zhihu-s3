import { expect, it } from 'vitest'
import { filterQuestionOptions } from '@prism/shared/domain/rules'

it('drops self-entry and catch-all choices without stripping specific answers or exclusivity', () => {
  const valid = [
    { text: '其他团队已经安排了带教', alone: false },
    { text: '我想自己写代码做原型', alone: false },
    { text: '暂时没有倾向', alone: true },
    { text: '不是', alone: false },
    { text: '不适用', alone: false },
  ]
  const catchAll = ['其他', '其它（请说明）', '我来说说自己的情况', '我想自己写', ' 自己填写… ',
    '我想用自己的话回答', '以上选项均不符合我的情况', '都不是，我想自己说'].map(text => ({ text, alone: true }))

  expect(filterQuestionOptions([...valid, ...catchAll])).toEqual(valid)
  expect(filterQuestionOptions([valid[0], ...catchAll])).toEqual([valid[0]])
  expect(filterQuestionOptions(catchAll)).toEqual([])
})
