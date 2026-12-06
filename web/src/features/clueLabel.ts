import type { Clue } from '../domain/types'

export const kindClass: Record<Clue['kind'], string> = {
  可选方向: 'path',
  可能原因: 'reason',
  可能没想到: 'blind',
  可以试做: 'trial',
}
export function clueText(n: Clue) {
  return n.text
}
/**
 * 表层是用户自己说过的话，标“你说过的”，再分理由 / 方向 / 限制；
 * 四类节点类型只用于 AI 提出的节点。
 */
export function clueLabel(n: Clue) {
  if (n.ref) return { cls: 'ref', label: '来自时间机器', sub: '' }
  if (n.source === 'user' && n.said) return { cls: 'said', label: '你说过的', sub: n.said }
  return { cls: kindClass[n.kind], label: n.kind, sub: '' }
}
