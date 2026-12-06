import type { ReactNode } from 'react'
import type { Clue } from '../domain/types'
import { useSession } from '../ui/context'
import { kindClass } from './clueLabel'
import { LAYERS, trialsFor } from './strata'

export { kindClass }
export function FactEditor({ id, place }: { id: string; place: 'board' | 'lab' }) {
  const { m, view, run } = useSession()
  const node = m!.clues.find(n => n.condition === id)
  const lab = m!.conditions.find(c => c.id === id)
  const revision = place === 'board' ? node?.conditionRevision : lab?.revision
  const row = place === 'board' ? m!.facts[id] ?? lab : lab
  const c = place === 'board' && node?.conditionLabel !== undefined && node.conditionOptions
    ? {label:node.conditionLabel, values:node.conditionOptions, verified:row?.verified}
    : row ?? (place === 'board' ? view.scenarios[m!.scenario].conditions.find(c => c.id === id) : undefined)
  if (!c) return null
  return (
    <div className="fact-editor">
      <p>
        <strong>{c.label}</strong>
        <span className="muted">
          {c.verified != null ? '已核实：' + c.values[c.verified] : '待核实'}
        </span>
      </p>
      <div className="btn-row">
        {c.values.map((v, i) => (
          <button
            key={i}
            disabled={c.verified === i}
            onClick={() => run({ type: 'correct', condition: id, value: i }, revision)}
          >
            确认：{v}
          </button>
        ))}
      </div>
    </div>
  )
}

/** 一个节点展开后的详情表格（照视觉稿：左列字段名，右列内容）。 */
export function NodeTable({ n, layer, editing }: { n: Clue; layer: number; editing?: ReactNode }) {
  const { m: active, run } = useSession(),
    m = active!
  const trials = trialsFor(m, n)
  const correction = [...m.corrections]
    .reverse()
    .find((c) => !c.undone && c.condition === (n.condition || n.id))
  const rows: [string, ReactNode][] = [[LAYERS[layer].item, editing ?? n.text]]
  if (layer === 0)
    rows.push([
      '来自',
      <>
        {n.ref ? '来自时间机器' : n.said ? '你在对话里说过（' + n.said + '）' : 'AI 补充的可选方向'}
        {n.lean && <span className="state st-lean">当前倾向</span>}
      </>,
    ])
  if (layer === 4) {
    rows.push(['为什么是它', n.quote === m.topic ? '它可能直接影响你说的理由能否成立。' : n.quote])
    rows.push([
      '带入岔路',
      <ul>
        <li>勾选「选入岔路」后，它会出现在岔路的变量控制台，取两种情况对比。</li>
        <li>只用你确认的取值，由程序计算。</li>
      </ul>,
    ])
    if (n.condition) rows.push(['事实更正', <FactEditor id={n.condition} place="board" />])
  } else rows.push(['为什么提出', <q>{n.quote}</q>])
  if (n.materials.length)
    rows.push([
      '相关材料',
      <ul>
        {n.materials.map((t) => (
          <li key={t.id}>
            {t.source}
            <span className="state st-plain">{t.status}</span>
            {t.relation && <span className="state st-plain">{t.relation}</span>}
          </li>
        ))}
      </ul>,
    ])
  if (layer !== 0 || trials.length)
    rows.push([
      '怎么核实 / 下一步',
      trials.length ? (
        <ul>
          {trials.map((t) => (
            <li key={t.id}>
              {t.text}
              <button
                className="text-link next-pick"
                aria-pressed={t.status !== '候选'}
                onClick={() => run({ type: 'clue', op: 'accept', id: t.id })}
              >
                {t.status !== '候选' ? '已设为下一步' : '设为下一步'}
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <span className="muted">还没有可以试做的事，可以在勘探助手里加一条。</span>
      ),
    ])
  return (
    <>
      <table>
        <tbody>
          {rows.map(([k, v]) => (
            <tr key={k}>
              <th>{k}</th>
              <td>{v}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {(correction || n.ref) && (
        <div className="btn-row">
          {correction && (
            <button onClick={() => run({ type: 'undo', id: correction.id }, n.conditionRevision ?? m.facts[correction.condition]?.revision ??
              m.conditions.find(c => c.id === correction.condition)?.revision)}>撤销事实更正</button>
          )}
          {n.ref && <button onClick={() => run({ type: 'revoke', id: n.ref! })}>撤销引用</button>}
        </div>
      )}
    </>
  )
}
