import { expect, test } from 'vitest'
import { ThinkingDisplay } from '../../../src/ai/thinking-display'

test('只流式发布可读的中文句子，跨片段的字段和数组不会泄露', () => {
  const display = new ThinkingDisplay()
  expect(display.push('multi tr')).toBe('')
  expect(display.push('ue。 search_quer')).toBe('')
  expect(display.push('ies: ["大厂后端。",')).toBe('')
  expect(display.push(' "国企技术岗"]\n用户在比较成长空间和稳定性。下一步')).toBe('用户在比较成长空间和稳定性。\n')
  expect(display.push('可以问两份岗位的答复期限。')).toBe('下一步可以问两份岗位的答复期限。\n')
  expect(display.finish()).toBe('')
})

test('屏蔽结构化草稿、字数要求和编号，结束时刷新完整的中文尾句', () => {
  const display = new ThinkingDisplay()
  expect(display.push('先生成 2 个选项，每项 ≤40 字。调用 ask_user 工具。依据清单编号 7。' +
    '```json\n{"选项":"这是草稿。"}\n```\n' +
    '引用 01960685-9a5d-7659-916c-a44aaaa00000。再考虑家人为什么更看重稳定')).toBe('')
  expect(display.finish()).toBe('再考虑家人为什么更看重稳定\n')
})

test('片段内的数字和正常中文标点仍可读', () => {
  const display = new ThinkingDisplay()
  expect(display.push('用户还有 21 天可以验证：「延期是否可行？」\n'))
    .toBe('用户还有 21 天可以验证：「延期是否可行？」\n')
})
