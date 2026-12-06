/**
 * 岔路画布的镜头（图 02，feature/ink-redesign）
 * - 鼠标在画布内移动：远景、山路、近景按不同幅度位移，镜头轻微推近。
 * - 滚轮 / 触控板：以光标为中心缩放（1–2.6 倍），山路、节点、标签一起缩放。
 * - 放大后按住拖动平移；双击或“复位”回到默认画面。
 * - 只在画布内拦截滚轮，离开画布页面正常滚动。
 * 变换直接写 CSS 变量，不触发 React 重渲染。
 */
import { useCallback, useEffect, useRef, useState } from 'react'

const MIN = 1
const MAX = 2.6

export function useInkCanvas() {
  const el = useRef<HTMLDivElement | null>(null)
  const cam = useRef({ s: 1, tx: 0, ty: 0, px: 0, py: 0 })
  const target = useRef({ px: 0, py: 0 })
  const frame = useRef(0)
  const pan = useRef<{ pointerId: number; x: number; y: number; tx: number; ty: number } | null>(null)
  const swallow = useRef(false)
  const [zoomed, setZoomed] = useState(false)
  // 画布可能晚于组件挂载才出现（还没有方案时不渲染），用 state 记节点以便重新绑定事件
  const [host, setHost] = useState<HTMLDivElement | null>(null)
  const attach = useCallback((node: HTMLDivElement | null) => {
    el.current = node
    setHost(node)
  }, [])

  const still = () =>
    matchMedia('(prefers-reduced-motion: reduce)').matches || document.documentElement.dataset.v2Motion === 'off'

  const write = useCallback(() => {
    const node = el.current
    if (!node) return
    const c = cam.current
    node.style.setProperty('--cam-s', c.s.toFixed(4))
    node.style.setProperty('--cam-x', c.tx.toFixed(2) + 'px')
    node.style.setProperty('--cam-y', c.ty.toFixed(2) + 'px')
    node.style.setProperty('--par-x', c.px.toFixed(4))
    node.style.setProperty('--par-y', c.py.toFixed(4))
  }, [])

  /** 平移限制在画面内，缩放后不露出空边。 */
  const clampPan = useCallback(() => {
    const node = el.current
    if (!node) return
    const c = cam.current
    const w = node.clientWidth,
      h = node.clientHeight
    c.tx = Math.min(0, Math.max(w - w * c.s, c.tx))
    c.ty = Math.min(0, Math.max(h - h * c.s, c.ty))
  }, [])

  const tick = useCallback(() => {
    const c = cam.current,
      t = target.current
    c.px += (t.px - c.px) * 0.09
    c.py += (t.py - c.py) * 0.09
    write()
    frame.current = Math.abs(t.px - c.px) + Math.abs(t.py - c.py) > 0.001 ? requestAnimationFrame(tick) : 0
  }, [write])

  const aim = useCallback(
    (px: number, py: number) => {
      target.current = { px, py }
      if (!frame.current) frame.current = requestAnimationFrame(tick)
    },
    [tick],
  )

  const zoomAt = useCallback(
    (cx: number, cy: number, next: number) => {
      const c = cam.current
      const s = Math.max(MIN, Math.min(MAX, next))
      c.tx = cx - ((cx - c.tx) * s) / c.s
      c.ty = cy - ((cy - c.ty) * s) / c.s
      c.s = s
      clampPan()
      write()
      setZoomed(s > 1.001)
    },
    [clampPan, write],
  )

  const reset = useCallback(() => {
    const node = el.current
    node?.classList.add('is-easing')
    cam.current = { ...cam.current, s: 1, tx: 0, ty: 0 }
    write()
    setZoomed(false)
    setTimeout(() => node?.classList.remove('is-easing'), 520)
  }, [write])

  useEffect(() => {
    const node = host
    if (!node) return
    const wheel = (e: WheelEvent) => {
      // 已是默认大小还继续缩小：交还给页面滚动，便于看下方的方案详情
      if (cam.current.s <= 1.001 && e.deltaY > 0 && !e.ctrlKey) return
      e.preventDefault()
      const r = node.getBoundingClientRect()
      const k = e.ctrlKey ? 0.012 : 0.0022 // 触控板捏合带 ctrlKey，幅度更小
      zoomAt(e.clientX - r.left, e.clientY - r.top, cam.current.s * Math.exp(-e.deltaY * k))
    }
    const end = (e: PointerEvent) => {
      if (pan.current?.pointerId !== e.pointerId) return
      pan.current = null
      node.classList.remove('is-panning')
      if (node.hasPointerCapture(e.pointerId)) node.releasePointerCapture(e.pointerId)
    }
    const lostCapture = (e: PointerEvent) => {
      if (e.target === node) end(e)
    }
    const move = (e: PointerEvent) => {
      const r = node.getBoundingClientRect()
      const p = pan.current
      if (p?.pointerId === e.pointerId && !(e.buttons & 1)) {
        end(e)
      } else if (p?.pointerId === e.pointerId) {
        const dx = e.clientX - p.x,
          dy = e.clientY - p.y
        if ((swallow.current || Math.hypot(dx, dy) > 4) && cam.current.s > 1.001) {
          if (!swallow.current) {
            swallow.current = true
            node.setPointerCapture(e.pointerId)
            node.classList.add('is-panning')
          }
          cam.current.tx = p.tx + dx
          cam.current.ty = p.ty + dy
          clampPan()
          write()
        }
      }
      if (e.pointerType === 'mouse' && !still())
        aim(((e.clientX - r.left) / r.width) * 2 - 1, ((e.clientY - r.top) / r.height) * 2 - 1)
    }
    const down = (e: PointerEvent) => {
      if (e.button !== 0 || pan.current) return
      pan.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, tx: cam.current.tx, ty: cam.current.ty }
      swallow.current = false
    }
    // 拖动平移后松手，不把这次当作点击节点
    const click = (e: MouseEvent) => {
      if (swallow.current && e.detail !== 0) {
        e.stopPropagation()
        e.preventDefault()
        swallow.current = false
      }
    }
    const leave = () => aim(0, 0)
    const dbl = (e: MouseEvent) => {
      if ((e.target as HTMLElement).closest('button, aside, header, a, input, select, textarea')) return
      reset()
    }
    node.addEventListener('wheel', wheel, { passive: false })
    node.addEventListener('pointermove', move)
    node.addEventListener('pointerdown', down)
    // 超过拖动阈值才捕获指针，普通单击仍由原按钮接收。
    window.addEventListener('pointerup', end, true)
    window.addEventListener('pointercancel', end, true)
    node.addEventListener('lostpointercapture', lostCapture)
    node.addEventListener('pointerleave', leave)
    node.addEventListener('click', click, true)
    node.addEventListener('dblclick', dbl)
    write()
    return () => {
      cancelAnimationFrame(frame.current)
      frame.current = 0
      pan.current = null
      swallow.current = false
      node.classList.remove('is-panning')
      node.removeEventListener('wheel', wheel)
      node.removeEventListener('pointermove', move)
      node.removeEventListener('pointerdown', down)
      window.removeEventListener('pointerup', end, true)
      window.removeEventListener('pointercancel', end, true)
      node.removeEventListener('lostpointercapture', lostCapture)
      node.removeEventListener('pointerleave', leave)
      node.removeEventListener('click', click, true)
      node.removeEventListener('dblclick', dbl)
    }
  }, [host, aim, clampPan, reset, write, zoomAt])

  return { ref: attach, zoomed, reset }
}
