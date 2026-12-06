/**
 * 认知岔路实验室 · 图 02 画中石径
 * 两条方案时，直接使用底图里画好的两条石径：路牌、三个节点、“当前决策”按设计坐标落在路上。
 * 镜头：滚轮以光标为中心缩放，放大后可拖动平移；鼠标移动时远景、山路、近景位移不同。
 * 交互与原 V2LabRoad 相同（onSelect(routeId, pointId)、aria 标签、data-* 属性）。
 */
import { useLayoutEffect, useRef, useState } from 'react'
import { Plate } from '../ui/plate'
import { useInkCanvas } from './inkCanvas'
import { V2RoadCheckpoints, V2RoadIcon } from './road'
import plate02 from '../assets/pdf/plate-02.webp'

/** 两条石径中线（岔口 → 远处亭子），设计坐标 */
const PATHS = [
  'M708 664 C 662 612, 596 562, 528 534 S 428 502, 407 476 S 336 430, 292 418 S 322 372, 352 346',
  'M748 664 C 792 612, 852 566, 912 540 S 972 508, 984 490 S 1084 456, 1124 428 S 1092 382, 1104 344',
]
/** 路牌位置（与图 02 的“问卷研究”“公开数据”气泡一致） */
const SIGNS = [
  { x: 356, y: 328 },
  { x: 1104, y: 350 },
]
const STOPS = [0.36, 0.5, 0.66]

export function PdfLabRoad({ plans, active, point, changed = [], onSelect }: any) {
  const camera = useInkCanvas()
  const frame = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const figure = frame.current!
    const scale = () => figure.style.setProperty('--reading-scale', String(figure.clientWidth / 1195))
    scale()
    const observer = new ResizeObserver(scale)
    observer.observe(figure)
    return () => observer.disconnect()
  }, [])
  const refs = [useRef<SVGPathElement>(null), useRef<SVGPathElement>(null)]
  const [pts, setPts] = useState<{ x: number; y: number }[][]>([[], []])
  const [hovered, setHovered] = useState<string | null>(null)
  useLayoutEffect(() => {
    setPts(
      refs.map((r) => {
        const el = r.current
        if (!el) return []
        const len = el.getTotalLength()
        return STOPS.map((t) => el.getPointAtLength(len * t))
      }),
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const roads = plans.slice(0, 2).map((plan: any, index: number) => ({
    ...plan,
    index,
    isActive: active === plan.route.id,
    isChanged: changed instanceof Set ? changed.has(plan.route.id) : changed.includes(plan.route.id),
  }))
  const choose = (routeId: string, nodeId?: string) => onSelect?.(routeId, nodeId ?? null)
  return (
    <figure ref={frame} className="v2-road-figure pdf-road-figure" aria-label="决策道路与关键节点">
      <div className={'v2-road-scene pdf-road' + (camera.zoomed ? ' is-zoomed' : '')} ref={camera.ref}>
        <div className="pdf-road-cam">
          <Plate src={plate02} className="pdf-road-far" />
          <Plate src={plate02} className="pdf-road-near" />
          <Plate src={plate02} className="pdf-road-mid">
            <svg className="pdf-road-svg" viewBox="0 0 1672 941" aria-hidden="true">
              {PATHS.map((d, i) => {
                const road = roads[i]
                const on = road && (road.isActive || hovered === road.route.id)
                return (
                  <g key={i}>
                    <path ref={refs[i]} d={d} className="pdf-road-line" />
                    <path
                      d={d}
                      className={'pdf-road-glow' + (on ? ' is-on' : '') + (road?.isChanged ? ' is-changed' : '')}
                      pathLength={1}
                    />
                    {road && (
                      <path
                        d={d}
                        className="pdf-road-hit"
                        data-route={road.route.id}
                        onClick={() => choose(road.route.id)}
                        onMouseEnter={() => setHovered(road.route.id)}
                        onMouseLeave={() => setHovered(null)}
                      />
                    )}
                  </g>
                )
              })}
            </svg>
            {roads.map((road: any) => {
              const label = '路线 ' + String.fromCharCode(65 + road.index)
              const sign = SIGNS[road.index]
              return (
                <div key={road.route.id} className="pdf-road-group">
                  <button
                    type="button"
                    className="v2-road-sign pdf-road-sign"
                    data-route={road.route.id}
                    style={{ left: sign.x, top: sign.y }}
                    aria-pressed={road.isActive && !point}
                    aria-label={'查看' + label + ' ' + road.route.text}
                    title={road.route.text}
                    onMouseEnter={() => setHovered(road.route.id)}
                    onMouseLeave={() => setHovered(null)}
                    onFocus={() => setHovered(road.route.id)}
                    onBlur={() => setHovered(null)}
                    onClick={() => choose(road.route.id)}
                  >
                    <span>{String.fromCharCode(65 + road.index)}</span>
                  </button>
                  {road.checkpoints?.slice(0, 3).map((cp: any, i: number) => {
                    const p = pts[road.index]?.[i]
                    if (!p) return null
                    const meta = V2RoadCheckpoints[i]
                    const selected = road.isActive && point === cp.id
                    const caption = cp.label && cp.label !== meta.title ? meta.title + ' · ' + cp.label : meta.title
                    return (
                      <button
                        key={cp.id}
                        type="button"
                        className={'v2-road-node pdf-road-node' + (road.isChanged ? ' is-changed' : '') + (road.isActive ? ' is-route-active' : '') + (i === 1 ? ' is-main' : '')}
                        data-route={road.route.id}
                        data-point={cp.id}
                        data-state={cp.state ?? 'unknown'}
                        data-kind={cp.kind ?? meta.kind}
                        style={{ left: p.x, top: p.y }}
                        aria-pressed={selected}
                        aria-label={label + ' ' + road.route.text + ' · ' + caption}
                        title={caption}
                        onMouseEnter={() => setHovered(road.route.id)}
                        onMouseLeave={() => setHovered(null)}
                        onClick={() => choose(road.route.id, cp.id)}
                      >
                        <V2RoadIcon index={i} size={13} />
                      </button>
                    )
                  })}
                </div>
              )
            })}
            <div className="v2-road-origin pdf-road-origin" style={{ left: 728, top: 708 }}>
              <span aria-hidden="true" />
              当前决策
            </div>
          </Plate>
        </div>
        <p className="pdf-road-hint" aria-hidden="true">
          {camera.zoomed ? '拖动平移 · 双击复位' : '滚轮缩放 · 移动鼠标观景'}
        </p>
        {camera.zoomed && (
          <button type="button" className="pdf-road-reset v2-secondary" onClick={camera.reset}>
            复位画面
          </button>
        )}
      </div>
      <figcaption className="v2-road-legend">
        {V2RoadCheckpoints.map((c: any, i: number) => (
          <span key={c.kind}>
            <V2RoadIcon index={i} size={15} />
            {c.title}
          </span>
        ))}
      </figcaption>
    </figure>
  )
}
