/**
 * 认知剖面 · 图 04 五层山河剖面（PDF 复刻）
 * 画面直接用 PDF 原图里的岩体（透明底），按五层的下边缘切开，各层放在不同纵深。
 * 按住拖动做有限角度旋转（左右 ±22°、俯仰 ±12°），层与层之间产生视差；默认视角与图 04 完全一致。
 * 真实 3D 重建会丢掉原画的水墨质感，所以采用“分层视差 + 有限角度旋转”（PDF 允许的方案）。
 * 引线跟随对应地层上的锚点；点击某层按原流程进入或挖掘，拖动只旋转。
 */
import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { DESIGN, Plate } from '../ui/plate'
import block from '../assets/pdf/plate-04-block.webp'
import background from '../assets/pdf/plate-04-bg.webp'

/** 每层的裁切多边形（设计坐标，取各层下边缘折线） */
const SHAPES = [
  [ [0, 0], [1672, 0], [1672, 440], [1260, 440], [800, 512], [380, 455], [0, 455] ],
  [ [0, 455], [380, 455], [800, 512], [1260, 440], [1672, 440], [1672, 534], [1260, 534], [800, 604], [380, 520], [0, 520] ],
  [ [0, 520], [380, 520], [800, 604], [1260, 534], [1672, 534], [1672, 622], [1260, 622], [800, 694], [380, 610], [0, 610] ],
  [ [0, 610], [380, 610], [800, 694], [1260, 622], [1672, 622], [1672, 708], [1260, 708], [800, 800], [380, 705], [0, 705] ],
  [ [0, 705], [380, 705], [800, 800], [1260, 708], [1672, 708], [1672, 941], [0, 941] ],
]
// 下边缘多留 2px 与下一层重叠，避免交界处的抗锯齿细缝。
const CUT_VERTICES = SHAPES.map((pts, i) =>
  pts.map(([x, y], j) => [x, i < SHAPES.length - 1 && j >= (i === 0 ? 2 : pts.length / 2) ? y + 2 : y]),
)
const CUTS = CUT_VERTICES.map((pts) => 'polygon(' + pts.map(([x, y]) => `${x}px ${y}px`).join(',') + ')')

const CORNERS = [[0, 0], [DESIGN.w, 0], [0, DESIGN.h], [DESIGN.w, DESIGN.h]]

/** 用变换后的四角反算平面坐标，包含透视、缩放和悬停偏移。 */
function toSlabPoint(slab: HTMLElement, x: number, y: number) {
  const [origin, right, bottom, corner] = Array.from(
    slab.querySelectorAll('.pdf-slab-vertex'),
    (vertex) => vertex.getBoundingClientRect(),
  )
  const ax = right.x - corner.x
  const ay = right.y - corner.y
  const bx = bottom.x - corner.x
  const by = bottom.y - corner.y
  const dx = origin.x - right.x - bx
  const dy = origin.y - right.y - by
  const determinant = ax * by - ay * bx
  if (!determinant) return null
  const gx = (dx * by - dy * bx) / determinant
  const gy = (ax * dy - ay * dx) / determinant

  const ux = right.x - origin.x + gx * (right.x - x)
  const uy = right.y - origin.y + gx * (right.y - y)
  const vx = bottom.x - origin.x + gy * (bottom.x - x)
  const vy = bottom.y - origin.y + gy * (bottom.y - y)
  const area = ux * vy - uy * vx
  if (!area) return null
  return {
    x: ((x - origin.x) * vy - (y - origin.y) * vx) * DESIGN.w / area,
    y: (ux * (y - origin.y) - uy * (x - origin.x)) * DESIGN.h / area,
  }
}

function containsRock(slab: HTMLElement, x: number, y: number) {
  const point = toSlabPoint(slab, x, y)
  if (!point) return false
  const points = CUT_VERTICES[Number(slab.dataset.layer)]
  let inside = false
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [xi, yi] = points[i]
    const [xj, yj] = points[j]
    if ((yi > point.y) !== (yj > point.y) && point.x < ((xj - xi) * (point.y - yi)) / (yj - yi) + xi) {
      inside = !inside
    }
  }
  if (!inside) return false

  const image = slab.querySelector('img')
  if (!image?.complete || !image.naturalWidth) return false
  const pixel = document.createElement('canvas')
  pixel.width = pixel.height = 1
  const context = pixel.getContext('2d')
  if (!context) return false
  const sx = Math.floor(point.x * image.naturalWidth / DESIGN.w)
  const sy = Math.floor(point.y * image.naturalHeight / DESIGN.h)
  context.drawImage(image, sx, sy, 1, 1, 0, 0, 1, 1)
  return context.getImageData(0, 0, 1, 1).data[3] > 0
}
/** 每层的纵深（px），上层更靠前 */
const DEPTH = [70, 35, 0, -35, -70]
/** 层上的锚点与标签位置（与图 04 一致）：标签左/右 */
const PINS = [
  { ax: 745, ay: 400, tx: 497, ty: 299, side: 'left' },
  { ax: 1020, ay: 532, tx: 1177, ty: 489, side: 'right' },
  { ax: 612, ay: 622, tx: 465, ty: 581, side: 'left' },
  { ax: 1020, ay: 716, tx: 1165, ty: 674, side: 'right' },
  { ax: 618, ay: 795, tx: 465, ty: 760, side: 'left' },
] as const
/** 与 CSS 中 perspective 一致；各层按纵深反向缩放，静止时与原图完全重合 */
const PERSPECTIVE = 1500
const HOME = { rx: 0, ry: 0 }
const LIMIT = { rx: 12, ry: 22 }

type Layer = { name: string; desc: string; count?: number; items?: unknown[] | number }

export function PdfStrata({ layers, activeIndex, explored, started, digging, onDig, onOpen, shovelRef }: any) {
  const rig = useRef<HTMLDivElement>(null)
  const anchors = useRef<(HTMLSpanElement | null)[]>([])
  const view = useRef({ ...HOME })
  const drag = useRef<{ pointerId: number; x: number; y: number; rx: number; ry: number } | null>(null)
  const swallow = useRef(false)
  const [pins, setPins] = useState<{ x: number; y: number }[]>(PINS.map((p) => ({ x: p.ax, y: p.ay })))
  const [turned, setTurned] = useState(false)
  const [easing, setEasing] = useState(false)
  const diggingNow = Number.isInteger(digging)
  const canDig = started && !!layers[activeIndex] && !explored.includes(activeIndex)

  /** 锚点的屏幕位置换回设计坐标，让标签与引线跟随所在的层。 */
  const measure = useCallback(() => {
    const canvas = rig.current?.closest('.plate-canvas') as HTMLElement | null
    if (!canvas) return
    const r = canvas.getBoundingClientRect()
    if (!r.width || !r.height) return
    const k = r.width / DESIGN.w
    setPins(
      anchors.current.map((el, i) => {
        const a = el?.getBoundingClientRect()
        return a ? { x: (a.left + a.width / 2 - r.left) / k, y: (a.top + a.height / 2 - r.top) / k } : { x: PINS[i].ax, y: PINS[i].ay }
      }),
    )
  }, [])
  const apply = useCallback(() => {
    rig.current?.style.setProperty('--rx', view.current.rx + 'deg')
    rig.current?.style.setProperty('--ry', view.current.ry + 'deg')
    measure()
  }, [measure])
  useLayoutEffect(() => {
    const canvas = rig.current?.closest('.plate-canvas')
    if (!canvas) return
    apply()
    const observer = new ResizeObserver(measure)
    observer.observe(canvas)
    window.addEventListener('resize', measure)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [apply, measure])

  const down = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || drag.current) return
    drag.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, ...view.current }
    e.currentTarget.setPointerCapture(e.pointerId)
    swallow.current = false
  }
  const move = (e: React.PointerEvent) => {
    const d = drag.current
    if (d?.pointerId !== e.pointerId) return
    const dx = e.clientX - d.x,
      dy = e.clientY - d.y
    if (!swallow.current && Math.hypot(dx, dy) < 5) return
    swallow.current = true
    rig.current?.classList.add('is-dragging')
    view.current = {
      ry: Math.max(-LIMIT.ry, Math.min(LIMIT.ry, d.ry + dx * 0.12)),
      rx: Math.max(-LIMIT.rx, Math.min(LIMIT.rx, d.rx - dy * 0.1)),
    }
    apply()
  }
  const up = (e: React.PointerEvent) => {
    if (drag.current?.pointerId !== e.pointerId) return
    drag.current = null
    rig.current?.classList.remove('is-dragging')
    setTurned(view.current.rx !== 0 || view.current.ry !== 0)
  }
  const reset = () => {
    view.current = { ...HOME }
    setEasing(true)
    apply()
    let frames = 0
    const follow = () => {
      measure()
      if (++frames < 40) requestAnimationFrame(follow)
      else setEasing(false)
    }
    requestAnimationFrame(follow)
    setTurned(false)
  }
  const syncSlabTransform = (e: React.TransitionEvent<HTMLDivElement>) => {
    if (e.propertyName === 'transform' && (e.target as HTMLElement).classList.contains('pdf-slab')) measure()
  }
  const select = (i: number) => {
    if (diggingNow) return
    if (canDig && i === activeIndex) onDig?.(i)
    else onOpen?.(i)
  }

  return (
    <div className="pdf-strata">
      <Plate src={background} className="pdf-strata-plate">
        <div
          className={'pdf-strata-rig' + (easing ? ' is-easing' : '')}
          ref={rig}
          onPointerDown={down}
          onPointerMove={move}
          onPointerUp={up}
          onPointerCancel={up}
          onLostPointerCapture={up}
          onTransitionEnd={syncSlabTransform}
          onTransitionCancel={syncSlabTransform}
          onClick={(e) => {
            if (swallow.current) {
              swallow.current = false
              return
            }
            // 浏览器在 preserve-3d 中可能只命中 rig。按前到后的顺序检查地层可见像素。
            const slabs = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('.pdf-slab'))
            const slab = slabs.find((layer) => containsRock(layer, e.clientX, e.clientY))
            if (slab) select(Number(slab.dataset.layer))
          }}
          aria-hidden="true"
        >
          {layers.map((_: Layer, i: number) => (
            <div
              key={i}
              className={
                'pdf-slab' +
                (canDig && i === activeIndex ? ' is-active' : '') +
                (explored.includes(i) ? ' is-done' : '') +
                (digging === i ? ' is-digging' : '')
              }
              data-layer={i}
              style={{ clipPath: CUTS[i], ['--z' as string]: DEPTH[i] + 'px', ['--s' as string]: String((PERSPECTIVE - DEPTH[i]) / PERSPECTIVE) }}
            >
              <img src={block} alt="" draggable={false} />
              {CORNERS.map(([left, top]) => (
                <span key={`${left},${top}`} className="pdf-slab-vertex" style={{ left, top }} />
              ))}
              <span
                className="pdf-slab-anchor"
                ref={(el) => void (anchors.current[i] = el)}
                style={{ left: PINS[i].ax, top: PINS[i].ay }}
              />
            </div>
          ))}
        </div>
        <svg className="pdf-strata-leaders" viewBox="0 0 1672 941" aria-hidden="true">
          {pins.map((p, i) => {
            const pin = PINS[i]
            const tagEdge = pin.side === 'left' ? pin.tx + 90 : pin.tx - 60
            return (
              <g key={i} className={canDig && i === activeIndex ? 'is-active' : ''}>
                <path d={`M${tagEdge} ${pin.ty + 22} L${(tagEdge + p.x) / 2} ${pin.ty + 22} L${p.x} ${p.y}`} />
                <circle cx={p.x} cy={p.y} r={6} />
              </g>
            )
          })}
        </svg>
        <div className="pdf-strata-tags" role="group" aria-label="五个认知地层">
          {layers.map((layer: Layer, i: number) => {
            const pin = PINS[i]
            const done = explored.includes(i)
            const active = canDig && i === activeIndex
            const status = done ? '已探索' : active ? '当前层' : '待探索'
            const count = layer.count ?? (Array.isArray(layer.items) ? layer.items.length : ((layer.items as number) ?? 0))
            return (
              <div key={i} className={'pdf-strata-tag is-' + pin.side} style={{ left: pin.tx, top: pin.ty }}>
                <button
                  type="button"
                  className={'v2-terrain-label' + (done ? ' is-done' : '') + (active ? ' is-active' : '')}
                  aria-label={`${active ? '挖掘' : '查看'}${layer.name}，${count} 条线索，${status}`}
                  aria-disabled={diggingNow}
                  aria-current={active ? 'step' : undefined}
                  title={`${layer.name} · ${layer.desc} · ${count} 条线索 · ${status}`}
                  onClick={() => select(i)}
                >
                  {layer.name}
                  {done && <span className="pdf-tag-done" aria-hidden="true">✓</span>}
                </button>
                {active && (
                  <button
                    ref={shovelRef}
                    type="button"
                    className={'pdf-strata-dig' + (diggingNow ? ' is-digging' : '')}
                    aria-label={`挖掘${layer.name}`}
                    title={`挖掘${layer.name}`}
                    aria-disabled={diggingNow}
                    onClick={() => !diggingNow && onDig?.(i)}
                  >
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M5 12h14m-5-5 5 5-5 5" />
                    </svg>
                  </button>
                )}
              </div>
            )
          })}
        </div>
      </Plate>
      <p className="pdf-strata-hint" aria-hidden="true">
        按住剖面左右拖动可旋转
      </p>
      {turned && (
        <button type="button" className="pdf-strata-reset v2-secondary" onClick={reset}>
          恢复默认视角
        </button>
      )}
    </div>
  )
}
