import type { RuleMatter as Matter } from '@prism/shared/domain/types'
import type { Clue, Material } from '../domain/types'
import type { GlyphName } from '../ui/glyphs'

export { isPending, layerOf } from './board-layers'

/** 认知剖面的五层（V14）。 */
export const LAYERS: { name: string; icon: GlyphName; item: string }[] = [
  { name: '原始主张', icon: 'flag', item: '主张内容' },
  { name: '证据', icon: 'doc', item: '证据内容' },
  { name: '隐含假设', icon: 'stack', item: '假设内容' },
  { name: '盲点', icon: 'eye', item: '盲点内容' },
  { name: '候选变量', icon: 'flask', item: '变量' },
]
export function materialsOf(clues: Clue[]): (Material & { from: Clue[] })[] {
  const map = new Map<string, Material & { from: Clue[] }>()
  for (const n of clues)
    for (const t of n.materials) {
      const hit = map.get(t.id)
      if (hit) hit.from.push(n)
      else map.set(t.id, { ...t, from: [n] })
    }
  // 核对过原文的排在前面，其次是摘要、只有链接、用户转述（V17）
  const rank: Record<Material['status'], number> = { 原文可核对: 0, 仅摘要: 1, 仅链接: 2, 用户转述: 3 }
  return [...map.values()].sort((a, b) => rank[a.status] - rank[b.status])
}
/** 节点相关的“可以试做”：共用材料，或彼此关联。 */
export function trialsFor(m: Matter, n: Clue) {
  const mats = new Set(n.materials.map((t) => t.id))
  return m.clues.filter(
    (t) =>
      t.kind === '可以试做' &&
      t.status !== '不相关' &&
      (t.materials.some((x) => mats.has(x.id)) || t.links.includes(n.id) || n.links.includes(t.id)),
  )
}

/**
 * 立体等轴地层柱，几何照搬视觉稿 v2：每层高 118，右侧卡片中心对齐圆点。
 * shown：生成过程中已出现的层数，地层从上往下逐层出现（W3）。
 */
export const STEP = 118
export function Column({ current, shown }: { current: number; shown: number }) {
  const g = [1, 2, 3, 4, 5]
  return (
    <svg className="colsvg" viewBox="0 0 250 720" aria-hidden="true">
      <defs>
        {g.map((k, i) => (
          <g key={k}>
            <linearGradient id={'gl' + i} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor={`var(--geo-${k}a)`} />
              <stop offset="1" stopColor={`var(--geo-${k}b)`} />
            </linearGradient>
            <linearGradient id={'gr' + i} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor={`var(--geo-${k}b)`} />
              <stop offset="1" stopColor={`var(--geo-${k}c)`} />
            </linearGradient>
          </g>
        ))}
        <linearGradient id="gt" x1="0" x2="1">
          <stop offset="0" stopColor="var(--geo-top-a)" />
          <stop offset="1" stopColor="var(--geo-top-b)" />
        </linearGradient>
      </defs>
      <path d="M18 62 L120 32 L222 62 L120 96 Z" fill="url(#gt)" stroke="var(--geo-top-line)" />
      <g fill="none" stroke="#fff" strokeOpacity=".7">
        <path d="M50 60 C 80 50 120 52 150 62 S 190 70 200 64" />
        <path d="M70 66 C 100 58 130 60 160 70" />
      </g>
      {g.map((_, i) => {
        if (i >= shown) return null
        const y = 62 + i * STEP,
          b = y + STEP,
          last = i === shown - 1
        const top = `M18 ${y} C 48 ${y + 6} 82 ${y + 38} 120 ${y + 34}`
        const cy = 150 + i * STEP,
          on = i === current
        return (
          <g key={i} className="stratum" style={{ animationDelay: i * 60 + 'ms' }}>
            <path
              d={`${top} L120 ${b + 34} ${last ? 'L18 ' + b + ' Z' : `C 82 ${b + 38} 48 ${b + 6} 18 ${b} Z`}`}
              fill={`url(#gl${i})`}
            />
            <path
              d={`M120 ${y + 34} C 160 ${y + 30} 196 ${y + 2} 222 ${y} L222 ${b} C 196 ${b + 2} 160 ${b + 30} 120 ${b + 34} Z`}
              fill={`url(#gr${i})`}
            />
            {[1, 2, 3].map((k) => {
              const yy = y + (k * STEP) / 4
              return (
                <g key={k} fill="none" stroke="#fff" strokeWidth="1">
                  <path
                    d={`M22 ${yy + 3} C 50 ${yy + 10} 85 ${yy + 36} 118 ${yy + 32}`}
                    strokeOpacity=".28"
                  />
                  <path
                    d={`M122 ${yy + 32} C 160 ${yy + 26} 195 ${yy + 4} 220 ${yy + 2}`}
                    strokeOpacity=".22"
                  />
                </g>
              )
            })}
            <path d={top} fill="none" stroke="#fff" strokeOpacity=".85" strokeWidth="1.6" />
            <path
              d={`M120 ${y + 34} C 160 ${y + 30} 196 ${y + 2} 222 ${y}`}
              fill="none"
              stroke="#fff"
              strokeOpacity=".7"
              strokeWidth="1.4"
            />
            <line
              x1="104"
              y1={cy}
              x2="244"
              y2={cy}
              stroke="var(--geo-dash)"
              strokeWidth="1.6"
              strokeDasharray="4 5"
            />
            <circle
              cx="104"
              cy={cy}
              r={on ? 9 : 7.5}
              fill="#fff"
              stroke={on ? 'var(--geo-pin-on)' : 'var(--geo-pin)'}
              strokeWidth="3"
            />
            <circle cx="246" cy={cy} r="3.5" fill="var(--geo-pin)" />
          </g>
        )
      })}
      {shown > 0 && (
        <>
          <path
            d={`M18 62 L18 ${62 + shown * STEP} M222 62 L222 ${62 + shown * STEP}`}
            stroke="var(--geo-edge)"
            strokeWidth="1"
          />
          <path d={`M120 96 L120 ${96 + shown * STEP}`} stroke="#fff" strokeOpacity=".6" />
        </>
      )}
    </svg>
  )
}
