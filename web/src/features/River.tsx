/**
 * 认知时间机器 · 长河（图 07）与版本对照（图 08）
 * - 已保存的判断版本按时间排在河上：较早的在上游远处，较新的在下游近处。
 * - 鼠标沿河移动，淡金水光沿河弯推进；靠近日期节点时高亮，点击才切换右侧记录。
 * - 拖动时间游标回溯，松手停在最近的真实版本。
 * - 近山、远山轻微视差。右侧面板固定。
 * 数据与操作沿用原 History：版本列表、版本对照（Compare）。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import type { Version } from '../domain/types'
import { Plate } from '../ui/plate'
import plate07 from '../assets/pdf/plate-07.webp'
import plate08 from '../assets/pdf/plate-08.webp'

/** 河道中线（设计坐标 1672×941），由上游到下游 */
const RIVER =
  'M452 446 C 400 452, 318 470, 300 492 S 352 538, 430 566 S 560 618, 600 668 S 668 736, 672 790 S 650 880, 628 941'
/** 节点在中线上的分布范围（上游 → 下游） */
const SPAN = [0.06, 0.66] as const
/** 图 08 顶部横河的中线 */
const STRIP = 'M150 330 C 260 318, 330 322, 420 318 S 560 330, 640 320 S 820 314, 900 322 S 1080 330, 1180 316 S 1360 300, 1460 296'

const date = (time: number) => new Date(time).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' })

type Pt = { x: number; y: number; t: number }

function usePath(d: string, sampleCount = 0) {
  const ref = useRef<SVGPathElement>(null)
  const [{ len, samples }, setPath] = useState<{ len: number; samples: Pt[] }>({ len: 0, samples: [] })
  useLayoutEffect(() => {
    const path = ref.current
    if (!path) return
    const len = path.getTotalLength()
    const samples = sampleCount
      ? Array.from({ length: sampleCount + 1 }, (_, i) => {
          const t = i / sampleCount
          const { x, y } = path.getPointAtLength(len * t)
          return { x, y, t }
        })
      : []
    setPath({ len, samples })
  }, [d, sampleCount])
  const at = useCallback(
    (t: number): Pt => {
      const p = ref.current?.getPointAtLength(len * t)
      return { x: p?.x ?? 0, y: p?.y ?? 0, t }
    },
    [len],
  )
  const nearest = useCallback(
    (x: number, y: number) => {
      let best = 0
      let dist = Infinity
      const check = (p: Pt) => {
        const d2 = (p.x - x) ** 2 + (p.y - y) ** 2
        if (d2 < dist) {
          dist = d2
          best = p.t
        }
      }
      for (const p of samples) check(p)
      for (let i = 1; i <= 4 && samples.length; i++) {
        const step = 1 / (sampleCount * 2 ** i)
        const center = best
        if (center >= step) check(at(center - step))
        if (center + step <= 1) check(at(center + step))
      }
      return { t: best, dist: Math.sqrt(dist) }
    },
    [at, samples, sampleCount],
  )
  return useMemo(() => ({ ref, len, at, nearest }), [len, at, nearest])
}

type ScreenPoint = { clientX: number; clientY: number }

/** 把屏幕坐标换成设计坐标（画布按 --plate-k 缩放、居中）。 */
function toDesign({ clientX, clientY }: ScreenPoint, canvas: HTMLElement, xOffset = 0) {
  const r = canvas.getBoundingClientRect()
  return { x: ((clientX - xOffset - r.left) / r.width) * 1672, y: ((clientY - r.top) / r.height) * 941 }
}

export function River({
  versions,
  selected,
  onSelect,
  onCompare,
  compareButtonRef,
  children,
}: {
  versions: Version[]
  selected: string
  onSelect: (id: string) => void
  onCompare: () => void
  compareButtonRef: React.Ref<HTMLButtonElement>
  children?: ReactNode
}) {
  const ordered = useMemo(() => [...versions].sort((a, b) => a.time - b.time), [versions])
  const [hover, setHover] = useState<string | null>(null)
  const [glow, setGlow] = useState<number | null>(null)
  const [cursor, setCursor] = useState<number | null>(null)
  const dragging = useRef<{ pointerId: number; xOffset: number } | null>(null)
  const frame = useRef(0)
  const pendingMove = useRef<ScreenPoint | null>(null)
  const host = useRef<HTMLElement>(null)
  const { ref, len, at, nearest } = usePath(RIVER, 400)
  useEffect(() => () => cancelAnimationFrame(frame.current), [])

  const spots = useMemo(() => {
    if (!len) return []
    const n = ordered.length
    return ordered.map((v, i) => {
      const t = n === 1 ? SPAN[1] : SPAN[0] + ((SPAN[1] - SPAN[0]) * i) / (n - 1)
      return { v, ...at(t) }
    })
  }, [ordered, len, at])
  const nodeGap = spots.reduce((gap, spot, i) => i ? Math.min(gap, spot.y - spots[i - 1].y) : gap, 941)
  const current = ordered.find((v) => v.id === selected)
  const currentSpot = spots.find((s) => s.v.id === selected)

  const canvas = () => host.current?.querySelector<HTMLElement>('.plate-canvas')
  const cancelMove = () => {
    cancelAnimationFrame(frame.current)
    frame.current = 0
    pendingMove.current = null
  }
  const move = (e: ReactPointerEvent) => {
    if (dragging.current && dragging.current.pointerId !== e.pointerId) return
    pendingMove.current = { clientX: e.clientX, clientY: e.clientY }
    if (frame.current) return
    frame.current = requestAnimationFrame(() => {
      frame.current = 0
      const c = canvas()
      const point = pendingMove.current
      pendingMove.current = null
      if (!c || !point) return
      const p = toDesign(point, c, dragging.current?.xOffset)
      host.current?.style.setProperty('--rx', String(p.x / 1672 - 0.5))
      host.current?.style.setProperty('--ry', String(p.y / 941 - 0.5))
      const near = nearest(p.x, p.y)
      if (dragging.current !== null) {
        setCursor(Math.max(SPAN[0], Math.min(SPAN[1], near.t)))
        return
      }
      setGlow(near.dist < 140 ? near.t : null)
      const close = spots.find((s) => Math.hypot(s.x - p.x, s.y - p.y) < 34)
      setHover(close?.v.id ?? null)
    })
  }
  const leave = () => {
    if (dragging.current !== null) return
    cancelMove()
    setGlow(null)
    setHover(null)
    host.current?.style.setProperty('--rx', '0')
    host.current?.style.setProperty('--ry', '0')
  }
  const startDrag = (e: ReactPointerEvent<HTMLSpanElement>) => {
    if (e.button !== 0 || dragging.current !== null) return
    cancelMove()
    e.currentTarget.setPointerCapture(e.pointerId)
    const xOffset = Number.parseFloat(getComputedStyle(e.currentTarget).getPropertyValue('--river-knob-shift')) || 0
    dragging.current = { pointerId: e.pointerId, xOffset }
    setCursor(currentSpot?.t ?? SPAN[1])
  }
  const clearDrag = (e: ReactPointerEvent) => {
    if (dragging.current?.pointerId !== e.pointerId) return
    dragging.current = null
    cancelMove()
    setCursor(null)
  }
  const endDrag = (e: ReactPointerEvent) => {
    if (dragging.current?.pointerId !== e.pointerId) return
    const c = canvas()
    if (c && spots.length) {
      const { x, y } = toDesign(e, c, dragging.current.xOffset)
      const { t } = nearest(x, y)
      const snap = spots.reduce((a, b) => (Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a))
      onSelect(snap.v.id)
    }
    clearDrag(e)
  }
  const knob = cursor != null ? at(cursor) : currentSpot
  const glowLen = 0.09
  return (
    <section
      className="river"
      aria-label="时间长河"
      style={{ "--river-node-gap": nodeGap } as CSSProperties}
      ref={host}
      onPointerMove={move}
      onPointerLeave={leave}
      onPointerUp={endDrag}
      onPointerCancel={clearDrag}
      onLostPointerCapture={clearDrag}
    >
      <Plate
        src={plate07}
        className="river-plate"
        artwork={<div className="river-near" aria-hidden="true" style={{ backgroundImage: `url(${plate07})` }} />}
      >
        <svg className="river-svg" viewBox="0 0 1672 941" aria-hidden="true">
          <path ref={ref} className="river-line" d={RIVER} />
          {glow != null && (
            <path
              className="river-glow"
              d={RIVER}
              pathLength={1}
              style={{ strokeDasharray: `${glowLen} 1`, strokeDashoffset: -(glow - glowLen / 2) }}
            />
          )}
          {cursor != null && (
            <path className="river-trace" d={RIVER} pathLength={1} style={{ strokeDasharray: `${cursor} 1` }} />
          )}
        </svg>
        {spots.map((s) => {
          const on = s.v.id === selected
          return (
            <button
              key={s.v.id}
              type="button"
              className={'river-node' + (on ? ' is-on' : '') + (hover === s.v.id ? ' is-near' : '')}
              style={{ left: s.x, top: s.y }}
              aria-pressed={on}
              aria-label={`${date(s.v.time)} · V${s.v.number}，${s.v.topic}`}
              onClick={() => onSelect(s.v.id)}
            >
              <span className="river-tag">
                {date(s.v.time)} / V{s.v.number}
              </span>
            </button>
          )
        })}
        {knob && spots.length > 1 && (
          <span
            className={'river-knob' + (cursor != null ? ' is-dragging' : '')}
            style={{ left: knob.x, top: knob.y }}
            role="slider"
            tabIndex={0}
            aria-label="时间游标"
            aria-valuemin={1}
            aria-valuemax={spots.length}
            aria-valuenow={spots.findIndex((s) => s.v.id === selected) + 1}
            onPointerDown={startDrag}
            onKeyDown={(e) => {
              const i = spots.findIndex((s) => s.v.id === selected)
              if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
                onSelect(spots[Math.max(0, i - 1)].v.id)
              } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
                onSelect(spots[Math.min(spots.length - 1, i + 1)].v.id)
              } else {
                return
              }
              e.preventDefault()
            }}
          />
        )}
      </Plate>
      <div className="river-head">{children}</div>
      <aside className="river-panel" aria-live="polite">
        {current ? (
          <div key={current.id} className="river-record">
            <p className="river-when">
              V{current.number} · {date(current.time)}
            </p>
            <p className="river-topic">{current.topic}</p>
            <h3 className="river-stance">{current.stance}</h3>
            <h4>当时的理由</h4>
            {current.reasons.length ? (
              current.reasons.slice(0, 3).map((r) => (
                <p key={r.id} className="river-field">
                  {r.text}
                </p>
              ))
            ) : (
              <p className="river-field is-empty">未记录</p>
            )}
            <h4>成立条件</h4>
            {current.conditions.length ? (
              current.conditions.slice(0, 3).map((c) => (
                <p key={c.id} className="river-field">
                  {c.text}
                </p>
              ))
            ) : (
              <p className="river-field is-empty">未记录</p>
            )}
            <button ref={compareButtonRef} type="button" className="primary river-compare" onClick={onCompare}>
              版本对照
            </button>
          </div>
        ) : (
          <p className="river-empty">还没有保存的判断。形成判断并存入时间机器后，会出现在这条长河上。</p>
        )}
      </aside>
    </section>
  )
}

/** 图 08：版本对照。顶部横河标出两个版本，下面是原有的对照内容。 */
export function RiverCompare({
  v,
  other,
  backLabel = '返回时间轴',
  onBack,
  titleRef,
  children,
}: {
  v: Version
  other?: { time: number; number?: number; label?: string }
  backLabel?: string
  onBack: () => void
  titleRef: React.Ref<HTMLHeadingElement>
  children: ReactNode
}) {
  const path = usePath(STRIP)
  const a = path.len ? path.at(0.317) : null
  const b = path.len ? path.at(0.753) : null
  return (
    <section className="river-compare-page" aria-label="版本对照">
      <Plate src={plate08} className="river-plate">
        <svg className="river-svg" viewBox="0 0 1672 941" aria-hidden="true">
          <path ref={path.ref} className="river-line is-strip" d={STRIP} />
        </svg>
        {a && (
          <span className="river-node is-static" style={{ left: a.x, top: a.y }}>
            <span className="river-tag is-top">
              {date(v.time)} · V{v.number}
            </span>
          </span>
        )}
        {b && other && (
          <span className="river-node is-static is-on" style={{ left: b.x, top: b.y }}>
            <span className="river-tag is-top">
              {other.label ?? `${date(other.time)} · V${other.number}`}
            </span>
          </span>
        )}
      </Plate>
      <header className="river-compare-head">
        <h3 ref={titleRef} className="river-compare-title" tabIndex={-1}>版本对照</h3>
        <p className="river-compare-topic">{v.topic}</p>
        <button type="button" className="v2-secondary river-back" onClick={onBack}>
          ← {backLabel}
        </button>
      </header>
      <div className="river-compare-body">{children}</div>
    </section>
  )
}
