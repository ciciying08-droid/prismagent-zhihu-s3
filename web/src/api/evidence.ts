// 证据面板（V2.1 ReviewEvidence）在线事项的分栏与文案。打包时注入冻结原件，原件不改。
// 不依赖其他模块，便于 node --test 直接加载。

type Relation = '支持' | '限定' | '反驳' | '无法判断' | '待复核'
interface EvidenceEntry {
  id: string
  relation?: Relation
  headline?: string
  supports?: string
  limit?: string
  missing?: string[]
  scope?: string
}
interface EvidenceClue {
  id: string
  text: string
  layer?: string
  source?: 'user' | 'ai'
  said?: '理由' | '方向' | '限制'
  lean?: boolean
  missingSlot?: string
  status?: string
  revision?: number
  materials: EvidenceEntry[]
}
export interface EvidenceMaterial extends EvidenceEntry {
  status?: string
  platform?: string
  quote?: string
  excerpt?: string
  from?: EvidenceClue[]
}
export interface EvidenceDetail {
  headline?: string
  supports?: string
  limit?: string
  missing?: string[]
  scope?: string
}

/** 每组默认显示的卡片数，其余折叠为“展开其余 N 条”。 */
export const EVIDENCE_FOLD = 5

const DECIDED = new Set<Relation>(['支持', '限定', '反驳'])

export function isEvidenceClaim(clue: EvidenceClue) {
  return clue.layer === 'claim' && clue.source === 'user' && clue.status !== '不相关' && !clue.missingSlot
}

function claimOrder(clue: EvidenceClue): [number, string] {
  if (clue.said === '方向' && clue.lean) return [0, '当前倾向「' + clue.text + '」']
  if (!clue.said) return [1, '原始主张']
  if (clue.said === '理由') return [2, '理由「' + clue.text + '」']
  if (clue.said === '方向') return [3, '方向「' + clue.text + '」']
  return [4, '限制「' + clue.text + '」']
}

/**
 * A2 已核对通过（valid）的关系。同一材料对照多条用户主张时，按当前倾向、原始主张、理由、其他方向的顺序取一条，
 * 卡片的标题和展开内容也取自这一条。`filter` 是“按已确认前提查看”选中的节点编号。
 */
export function evidenceRelation(material: EvidenceMaterial, filter = ''):
  { relation: Relation; scopeLabel: string; detail: EvidenceDetail; claim: EvidenceClue } | undefined {
  let best: { rank: number; relation: Relation; scopeLabel: string; detail: EvidenceDetail; claim: EvidenceClue } | undefined
  for (const clue of material.from ?? []) {
    if (!isEvidenceClaim(clue)) continue
    if (filter && clue.id !== filter) continue
    const entry = clue.materials.find(row => row.id === material.id)
    if (!entry?.relation || !DECIDED.has(entry.relation) && entry.relation !== '待复核') continue
    const [claimRank, scopeLabel] = claimOrder(clue)
    const rank = claimRank + (entry.relation === '待复核' ? 10 : 0)
    if (best && best.rank <= rank) continue
    const { headline, supports, limit, missing, scope } = entry
    best = { rank, relation: entry.relation, scopeLabel, detail: { headline, supports, limit, missing, scope }, claim: clue }
  }
  if (best) {
    const { relation, scopeLabel, detail, claim } = best
    return { relation, scopeLabel, detail, claim }
  }
}

/** 卡片的核对说明。`other` 为“其他有价值的资料”一栏。搜索结果只读了摘要；“缺少原文”只给确实没有正文的材料。 */
export function evidenceLimitation(material: EvidenceMaterial, other: boolean): string | null {
  if (material.status === '仅链接') return '当前仅有链接，未核对原文是否支持此判断'
  if (material.status === '仅摘要') return material.platform === '网页' ? '依据全网搜索摘要，未读全文' : '依据知乎搜索摘要，未读全文'
  if (!other) return null
  return material.quote || material.excerpt ? '可作背景参考，当前内容无法直接支持本次判断' : '当前材料缺少可核对的原文，暂无法支持判断'
}
