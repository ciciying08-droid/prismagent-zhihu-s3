import type { ReactNode } from 'react'
import { Logo } from './art'

/**
 * 对话消息。AI 回复的文字由事项状态流逐字送达（done 为 false 时只是已到达的部分），
 * 这里只负责显示：还没有字时显示“在想”，有字但没说完时显示光标。
 * 认知剖面与岔路的悬浮对话面板复用同一套样式。
 */
export function UserMsg({
  children,
  muted,
  name,
  via,
}: {
  children: ReactNode
  muted?: boolean
  name?: string
  via?: boolean
}) {
  return (
    <div className={'msg user' + (muted ? ' muted' : '') + (via ? ' via' : '')}>
      <div className="bubble" style={name ? { viewTransitionName: name } : undefined}>
        {children}
      </div>
    </div>
  )
}

/** AI 消息不加气泡，左侧一枚小棱镜；每个问题下方一行“为什么问”。 */
export function AiMsg({
  text,
  done = true,
  why,
  reflection,
  live = false,
  note = false,
  children,
}: {
  text: string
  done?: boolean
  why?: string
  reflection?: string
  live?: boolean
  note?: boolean
  children?: ReactNode
}) {
  const thinking = !done && !text
  return (
    <div className={'msg ai' + (live ? ' live' : '') + (note ? ' note' : '')}>
      <span className={'ai-mark' + (thinking ? ' thinking' : '')} aria-hidden="true">
        <Logo size={20} />
      </span>
      {reflection && <p className="ai-text reflection">{reflection}</p>}
      {thinking ? (
        <p className="ai-text" role="status">正在想…</p>
      ) : (
        <p className="ai-text">
          {text}
          {!done && <span className="caret" aria-hidden="true" />}
        </p>
      )}
      {done && why && <p className="why">为什么问：{why}</p>}
      {done && children}
    </div>
  )
}
