/**
 * PDF 复刻 · 底图舞台
 * 每页的画面来自 PDF 参考图去掉文字与控件后的底图（1672×941）。
 * 底图放在一张同尺寸的设计画布里，按视口等比放大并铺满（与 cover 相同），
 * 画上要对位的节点、标签作为画布子元素，用设计坐标摆放，任何窗口尺寸都与画面对齐。
 * 页面其他控件用 --u（1 个设计像素在屏幕上的长度）换算 PDF 中的尺寸与间距。
 */
import { useEffect, type CSSProperties, type ReactNode } from 'react'

export const DESIGN = { w: 1672, h: 941 }

/** 全局只需挂一次：把铺满比例写到根元素上。 */
export function usePlateScale() {
  useEffect(() => {
    const root = document.documentElement
    const update = () => {
      const w = root.clientWidth,
        h = window.innerHeight
      const narrow = w < 900
      // 桌面：铺满视口（cover）；窄屏：按宽度缩放，画面作为页首横幅
      const k = narrow ? w / DESIGN.w : Math.max(w / DESIGN.w, h / DESIGN.h)
      root.style.setProperty('--plate-k', k.toFixed(5))
      root.style.setProperty('--plate-width-k', (w / DESIGN.w).toFixed(5))
      root.dataset.plate = narrow ? 'narrow' : 'wide'
      // 1 个设计像素在屏幕上的长度；窄屏固定为 0.5px，保证字号可读
      root.style.setProperty('--u', (narrow ? 0.5 : Math.min(w / DESIGN.w, h / DESIGN.h)).toFixed(5) + 'px')
    }
    update()
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])
}

export function Plate({
  src,
  className = '',
  fixed = false,
  style,
  artwork,
  children,
}: {
  src: string
  className?: string
  fixed?: boolean
  style?: CSSProperties
  artwork?: ReactNode
  children?: ReactNode
}) {
  return (
    <div className={'plate ' + className + (fixed ? ' is-fixed' : '')} style={style}>
      <div className="plate-canvas">
        <img className="plate-img" src={src} alt="" aria-hidden="true" draggable={false} decoding="async" />
        {artwork}
        {children}
      </div>
    </div>
  )
}
