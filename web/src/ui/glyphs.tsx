import type { CSSProperties } from 'react'

/** 图标路径取自视觉稿 v2（docx/prd/评审记录/设计稿/剖面与岔路_视觉稿v2.html），线性、圆角端点。 */
const paths = {
  flag: <path d="M5 21V4M5 4h11l-2 4 2 4H5" />,
  doc: (
    <>
      <rect x="5" y="3" width="14" height="18" rx="2" />
      <path d="M9 8h6M9 12h6M9 16h4" />
    </>
  ),
  stack: (
    <>
      <path d="M12 4 3 8.5 12 13l9-4.5z" />
      <path d="m3 12.5 9 4.5 9-4.5" />
      <path d="m3 16.5 9 4.5 9-4.5" />
    </>
  ),
  eye: (
    <>
      <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  flask: (
    <>
      <path d="M9 3h6M10 3v6L4.5 19a1.5 1.5 0 0 0 1.3 2h12.4a1.5 1.5 0 0 0 1.3-2L14 9V3" />
      <path d="M7.5 14h9" />
    </>
  ),
  link: (
    <>
      <path d="M14 4h6v6M20 4l-9 9" />
      <path d="M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5" />
    </>
  ),
  book: (
    <>
      <path d="M3 5.5C5 4.5 8.5 4.5 12 6c3.5-1.5 7-1.5 9-.5V19c-2-1-5.5-1-9 .5-3.5-1.5-7-1.5-9-.5z" />
      <path d="M12 6v13.5" />
    </>
  ),
  target: (
    <>
      <circle cx="12" cy="12" r="9" />
      <circle cx="12" cy="12" r="5" />
      <circle cx="12" cy="12" r="1.5" />
    </>
  ),
  clip: (
    <>
      <rect x="5" y="4" width="14" height="17" rx="2" />
      <path d="M9 4V3h6v1M9 10h6M9 14h6" />
    </>
  ),
  bars: <path d="M4 20V14M9 20V10M14 20V6M19 20V3" />,
  sliders: (
    <>
      <path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1" />
      <circle cx="15" cy="6" r="2" />
      <circle cx="9" cy="12" r="2" />
      <circle cx="17" cy="18" r="2" />
    </>
  ),
  cap: (
    <>
      <path d="m2 9 10-5 10 5-10 5z" />
      <path d="M6 11v5c3 2 9 2 12 0v-5M22 9v6" />
    </>
  ),
  coins: (
    <>
      <ellipse cx="12" cy="6" rx="7" ry="3" />
      <path d="M5 6v6c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12v6c0 1.7 3.1 3 7 3s7-1.3 7-3v-6" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5M12 8h.01" />
    </>
  ),
  play: <path d="M7 4v16l13-8z" />,
  check: <path d="m5 12 5 5 9-10" />,
  pen: (
    <>
      <path d="M4 20h4L19 9l-4-4L4 16z" />
      <path d="m14 6 4 4" />
    </>
  ),
  x: <path d="M6 6l12 12M18 6 6 18" />,
  up: <path d="m6 15 6-6 6 6" />,
  plus: <path d="M12 5v14M5 12h14" />,
  fork: (
    <>
      <circle cx="5" cy="12" r="2.2" />
      <circle cx="18.5" cy="4.5" r="2.2" />
      <circle cx="16" cy="19.5" r="2.2" />
      <path d="M7.2 12h3l6.2-6.4M10.2 12l4.2 6" />
    </>
  ),
  pin: <path d="m8 3 10 2-3 5 1 4-4-1-4 7 1-8-4-1 4-4-1-4Z" />,
  calendar: (
    <>
      <rect x="4" y="5" width="16" height="15" rx="2" />
      <path d="M4 10h16M9 3v4M15 3v4" />
    </>
  ),
  toggle: (
    <>
      <rect x="3" y="7" width="18" height="10" rx="5" />
      <circle cx="16" cy="12" r="3" />
    </>
  ),
}
export type GlyphName = keyof typeof paths
export function G({
  name,
  size = 22,
  width = 1.8,
  style,
  className = '',
}: {
  name: GlyphName
  size?: number
  width?: number
  style?: CSSProperties
  className?: string
}) {
  return (
    <svg
      className={'glyph ' + className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={width}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={style}
    >
      {paths[name]}
    </svg>
  )
}

/** 工作页头部：大图标、大标题、副标题，下接“当前判断”条（V14，C2 标题字号的例外）。 */
export function PageHead({
  icon,
  title,
  sub,
  judge,
}: {
  icon: GlyphName
  title: string
  sub: string
  judge: string
}) {
  return (
    <>
      <svg className="topo" viewBox="0 0 420 190" aria-hidden="true">
        <g fill="none" strokeWidth="1.2">
          <path d="M40 0 C 120 60 220 10 300 70 S 400 150 430 120" />
          <path d="M80 0 C 150 50 240 0 320 55 S 410 130 430 100" />
          <path d="M130 0 C 190 40 260 -5 340 40 S 415 105 430 80" />
          <path d="M0 40 C 90 110 200 60 280 120 S 380 200 430 170" />
          <path d="M0 80 C 80 150 190 110 260 160 S 360 230 430 210" />
        </g>
      </svg>
      <header className="head">
        <G name={icon} size={72} width={1.4} className="head-icon" />
        <div>
          <h1>{title}</h1>
          <p>{sub}</p>
        </div>
      </header>
      <div className="judge">
        <G name="target" />
        <span>当前判断：</span>
        <b>{judge}</b>
      </div>
    </>
  )
}
