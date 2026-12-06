import { CONDITION_LIMIT } from '../api/local'
import { uid } from '../domain/id'
import { useState } from 'react'
import type { Condition, Matter, Note, Pin } from '../domain/types'
import { key, pinStatus } from '../domain/rules'
import { useSession } from '../ui/context'
import { G } from '../ui/glyphs'

const marks = { yes: ['✓', '成立', 'ok'], no: ['✕', '不成立', 'bad'], unknown: ['?', '未知', 'unk'] }
const letter = (i: number) => String.fromCharCode(65 + i)

export function Config({ finish }: { finish: () => void }) {
  const { m: active, view, run } = useSession(),
    m = active!,
    s = view.scenarios[m.scenario]
  const [roads, updateRoads] = useState<Note[]>(structuredClone(m.setup?.routes ?? m.routes)),
    [cs, updateCs] = useState<Condition[]>(structuredClone(m.setup?.conditions ?? m.conditions))
  function setRoads(routes: Note[]) {
    updateRoads(routes)
    void run({ type: 'setup', routes, conditions: cs })
  }
  function setCs(conditions: Condition[]) {
    updateCs(conditions)
    void run({ type: 'setup', routes: roads, conditions })
  }
  const addRoad = (r?: Note) => setRoads([...roads, r ?? { id: uid(), text: '' }])
  const addC = (c?: Condition) =>
    setCs([...cs, c ?? { id: uid(), label: '', values: ['成立', '不成立'], verified: null }])
  const changeC = (id: string, patch: Partial<Condition>) =>
    setCs(cs.map((c) => (c.id === id ? { ...c, ...patch } : c)))
  return (
    <section className="config">
      <h2>先确认要比较的路和条件</h2>
      <p className="muted">根据你写的话给出候选，点选或自己填。2–3 条路，1–8 个两值条件。更多变量类型可在实验中添加。</p>
      <div className="config-group">
        <h3>
          要比较的路 <small>{roads.length}/3</small>
        </h3>
        {roads.map((r, i) => (
          <div className="edit-row" key={r.id}>
            <span className="route-letter">{letter(i)}</span>
            <input
              aria-label={'路 ' + (i + 1)}
              value={r.text}
              placeholder="写一条路"
              onChange={(e) =>
                setRoads(roads.map((n) => (n.id === r.id ? { ...n, text: e.target.value } : n)))
              }
            />
            <button
              className="ghost"
              aria-label={'移除路 ' + (i + 1)}
              onClick={() => setRoads(roads.filter((n) => n.id !== r.id))}
            >
              移除
            </button>
          </div>
        ))}
        <div className="choices">
          {s.routes
            .filter((r) => !roads.some((x) => x.id === r.id))
            .map((r) => (
              <button
                className="pill"
                disabled={roads.length >= 3}
                key={r.id}
                onClick={() => addRoad(r)}
              >
                ＋ {r.text}
              </button>
            ))}
          <button className="pill pill-own" disabled={roads.length >= 3} onClick={() => addRoad()}>
            加一条路
          </button>
        </div>
      </div>
      <div className="config-group">
        <h3>
          要试的条件 <small>{cs.length}/{CONDITION_LIMIT}</small>
        </h3>
        {cs.map((c, i) => (
          <div className="condition-entry" key={c.id}>
            <div className="edit-row">
              <input
                aria-label={'条件 ' + (i + 1)}
                readOnly={c.verified !== null || !!c.ref}
                value={c.label}
                placeholder="例如：能否拿到需要的数据"
                onChange={(e) => changeC(c.id, { label: e.target.value })}
              />
              <button className="ghost" onClick={() => setCs(cs.filter((n) => n.id !== c.id))}>
                移除条件
              </button>
            </div>
            <div className="condition-values">
              {c.values.map((v, j) => (
                <input
                  aria-label={'条件 ' + (i + 1) + ' 情况 ' + (j + 1)}
                  key={j}
                  readOnly={c.verified !== null || !!c.ref}
                  value={v}
                  onChange={(e) => {
                    const vals: [string, string] = [...c.values]
                    vals[j] = e.target.value
                    changeC(c.id, { values: vals })
                  }}
                />
              ))}
            </div>
          </div>
        ))}
        <div className="choices">
          {s.conditions
            .filter((r) => !cs.some((x) => x.id === r.id))
            .map((c) => (
              <button className="pill" disabled={cs.length >= CONDITION_LIMIT} key={c.id} onClick={() => addC(c)}>
                ＋ {c.label}
              </button>
            ))}
          <button className="pill pill-own" disabled={cs.length >= CONDITION_LIMIT} onClick={() => addC()}>
            加一个条件
          </button>
        </div>
      </div>
      <button
        className="run"
        onClick={async () => {
          if (await run({ type: 'configure', routes: roads, conditions: cs })) finish()
        }}
      >
        开始比较
      </button>
    </section>
  )
}

export function PinCard({ p, m, index }: { p: Pin; m?: Matter; index: number }) {
  const { run } = useSession(),
    status = m ? pinStatus(m, p) : ''
  return (
    <article className="pin-card">
      <header>
        <strong>
          <G name="pin" size={15} />
          固定对比 {index + 1}
        </strong>
        {status && <span className="state st-edit">{status}</span>}
      </header>
      <p className="pin-facts">
        {p.conditions.map((c) => {
          const value = p.values[c.id]
          return <span className="tag" key={c.id}>{c.label}：{value == null ? '未设置' : c.values[value]}</span>
        })}
      </p>
      {(p.plans ?? []).map((plan, i) => (
        <div className="pin-route" key={plan.route.id}>
          <b>
            {letter(i)}：{plan.route.text}
          </b>
          <ul className="res">
            {plan.reasons.map((r) => (
              <li key={r.id}>
                <div className="res-line">
                  <span className={'mk ' + marks[r.state][2]}>{marks[r.state][0]}</span>
                  <span className="res-text">{r.text}</span>
                </div>
              </li>
            ))}
          </ul>
        </div>
      ))}
      {!p.plans &&
        p.results.map((r) => (
          <div className="pin-route" key={r.route.id}>
            <b>{r.route.text}</b>
            {r.lines.map((l) => (
              <p key={l.id}>{l.text}</p>
            ))}
          </div>
        ))}
      {status === '基于旧条件' && (
        <button onClick={() => run({ type: 'pin', base: p.id })}>用新条件重算</button>
      )}
    </article>
  )
}

