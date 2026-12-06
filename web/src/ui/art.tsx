const icons = {
  explore: 'M3 19 9 5l4 9 3-6 5 11H3Zm6-14 1 9 3 0',
  fork: 'M5 20v-3c0-5 12-3 12-10V3m-4 4 4-4 4 4M5 16V4m-3 3 3-3 3 3',
  time: 'M3 10a9 9 0 1 1 1 7M3 4v6h6m3-4v6l4 2',
  arrow: 'M4 12h15m-5-5 5 5-5 5',
  up: 'M12 19V5m-6 6 6-6 6 6',
  mic: 'M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3Zm-6-3a6 6 0 0 0 12 0m-6 6v3m-3 0h6',
  stop: 'M7 7h10v10H7V7Z',
  send: 'M21 3 3 10.4l7.2 2.7L13 21l8-18Zm-10.8 10.1L15 9',
  filter: 'M4 6h16M7 12h10m-7 6h4',
  close: 'm6 6 12 12M18 6 6 18',
  down: 'm6 9 6 6 6-6',
  bubble: 'M4 4h16v12H9l-5 4V4Zm4 5h8m-8 3h5',
  book: 'M3 4h8l1 2 1-2h8v14h-8l-1 2-1-2H3V4Z',
  form: 'M5 3h10l4 4v14H5V3Zm4 7h6m-6 4h6',
  layers: 'm12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5m-18 4 9 5 9-5',
  check: 'm4 12 5 5L20 6',
  plus: 'M12 4v16M4 12h16',
  back: 'M20 12H4m6-6-6 6 6 6',
  search: 'M15 15l5 5M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0',
  pin: 'm8 3 10 2-3 5 1 4-4-1-4 7 1-8-4-1 4-4-1-4Z',
  spark: 'm12 2 2.5 7.5L22 12l-7.5 2.5L12 22l-2.5-7.5L2 12l7.5-2.5L12 2Z',
  info: 'M12 11v6m0-11v1M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0',
  person: 'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2m12-14a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
  link: 'm9 15 6-6m-6 3-2 2a3 3 0 0 0 4 4l3-3m-4-6 3-3a3 3 0 0 1 5 4l-2 2',
}
export function I({ name, size = 18 }: { name: keyof typeof icons; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={icons[name]} />
    </svg>
  )
}
/** 棱镜：一束光进入，分成三束，对应三个模块。 */
export function Logo({ size = 26 }: { size?: number }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 32 32" width={size} height={size} className="logo">
      <path d="M1 17.5h9" stroke="var(--faint)" strokeWidth="1.6" strokeLinecap="round" />
      <path
        d="M13 4 23 26H3Z"
        fill="var(--primary-soft)"
        stroke="var(--ink-2)"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <g strokeWidth="1.9" strokeLinecap="round">
        <path d="m18.4 15.4 12-4.6" stroke="var(--mod-explore)" />
        <path d="m19.2 17.4 11.4 0" stroke="var(--mod-fork)" />
        <path d="m20 19.4 10.4 4.4" stroke="var(--mod-time)" />
      </g>
    </svg>
  )
}
