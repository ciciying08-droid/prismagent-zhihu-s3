/**
 * 认知探路（图 03）右侧山径上的进度节点。
 * 画面里的金色山径来自底图；节点按了解程度点亮，沿山径均匀分布。坐标为设计坐标（1672×941）。
 */
import { useLayoutEffect, useRef, useState } from 'react'
import { Plate } from '../ui/plate'
import plate03 from '../assets/pdf/plate-03.webp'

const TRAIL =
  'M1086 562 C 1150 548, 1215 532, 1262 506 S 1300 452, 1340 442 S 1392 430, 1404 392 S 1436 330, 1443 308 S 1430 268, 1448 252 S 1490 232, 1512 226'
const COUNT = 9

export function ChatTrail({ pct }: { pct: number }) {
  const path = useRef<SVGPathElement>(null)
  const [dots, setDots] = useState<{ x: number; y: number }[]>([])
  useLayoutEffect(() => {
    const el = path.current
    if (!el) return
    const len = el.getTotalLength()
    setDots(Array.from({ length: COUNT }, (_, i) => el.getPointAtLength((len * i) / (COUNT - 1))))
  }, [])
  const reached = Math.round((Math.max(0, Math.min(100, pct)) / 100) * (COUNT - 1))
  return (
    <Plate src={plate03} className="chat-plate">
      <svg className="chat-trail" viewBox="0 0 1672 941" aria-hidden="true">
        <path ref={path} d={TRAIL} fill="none" stroke="none" />
      </svg>
      {dots.map((p, i) => (
        <span
          key={i}
          aria-hidden="true"
          className={'chat-stop' + (i < reached ? ' is-done' : i === reached ? ' is-now' : '')}
          style={{ left: p.x, top: p.y }}
        />
      ))}
    </Plate>
  )
}
