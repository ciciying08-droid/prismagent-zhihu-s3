import { useState, type ReactNode } from 'react'
import { useSession } from './context'
import { I, Logo } from './art'

export type Module = 'explore' | 'fork'
const names: Record<Module, string> = { explore: '认知勘探', fork: '认知岔路' }

/** 品牌与认知时间机器固定在两端；中间放当前模块的状态与操作。 */
export function Bar({
  module,
  stage,
  children,
  actions,
}: {
  module?: Module
  stage?: string
  children?: ReactNode
  actions?: ReactNode
}) {
  const { m, view, home, history, navigate } = useSession()
  const steps = m && view.demo && m.topic === view.scenarios[m.scenario].prompt
  return (
    <>
    <header className="bar">
        <button
          className="brand"
          onClick={() => home()}
          aria-label="PrismAgent 首屏"
        >
          <Logo />
          <span>PrismAgent</span>
        </button>
        {module && (
          <span className={'module module-' + module}>
            <I name={module === 'explore' ? 'explore' : 'fork'} size={16} />
            {names[module]}
            {stage && <span className="module-stage">{stage}</span>}
          </span>
        )}
        <div className="bar-mid">{children}</div>
        {actions && <div className="bar-actions">{actions}</div>}
        {view.demo && <span className="env" title="当前为本地演示数据">演示</span>}
        {navigate && (
          <button className="time-btn profile-btn" aria-label="个人中心" onClick={() => navigate('profile')}>
            <I name="person" size={16} />
            <span>个人中心</span>
          </button>
        )}
        <button className="time-btn" aria-label="认知时间机器" onClick={() => history('saved')}>
          <I name="time" size={16} />
          <span>认知时间机器</span>
        </button>
      </header>
      {steps && <Steps />}
    </>
  )
}

const OFF = 'prism.steps.off'
/**
 * 演示场景三步进度（W4 / V8，待组会追认）：只在演示场景显示，可以跳步、可以关掉。
 * 不改变 F-8：两个模块仍然都能直接进入。
 */
function Steps() {
  const { m, page, go, history } = useSession()
  const [off, setOff] = useState(() => {
    try {
      return localStorage.getItem(OFF) === '1'
    } catch {
      return false
    }
  })
  if (off || !m) return null
  const items: [string, boolean, () => void][] = [
    ['认知勘探', page !== 'lab', () => go(m.cursor > 0 ? 'board' : 'chat')],
    ['认知岔路', page === 'lab', () => go('lab')],
    ['认知时间机器', false, () => history('saved')],
  ]
  return (
    <nav className="steps" aria-label="演示步骤">
      <span className="muted">演示步骤</span>
      {items.map(([name, on, jump], i) => (
        <span key={name} className="step-wrap">
          {i > 0 && <span className="step-arrow" aria-hidden="true">→</span>}
          <button className="step" aria-current={on ? 'step' : undefined} onClick={jump}>
            <b>{i + 1}</b>
            {name}
          </button>
        </span>
      ))}
      <button
        className="step-close"
        aria-label="关闭演示步骤"
        onClick={() => {
          try {
            localStorage.setItem(OFF, '1')
          } catch {
            /* 无法写入时只在本次关闭 */
          }
          setOff(true)
        }}
      >
        ×
      </button>
    </nav>
  )
}
