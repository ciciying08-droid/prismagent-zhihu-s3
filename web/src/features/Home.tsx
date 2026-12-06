import { useRef, useState } from 'react'
import { useSession } from '../ui/context'
import { I } from '../ui/art'
import { Plate } from '../ui/plate'
import plate01 from '../assets/pdf/plate-01.webp'
import { Bar } from '../ui/Bar'
import type { Scenario } from '../domain/types'
import { V2ProfileStartDialog } from '../v2/center'

export type HomeDraft = { topic: string; scenario: Scenario }

export function Home({ draft }: { draft?: HomeDraft }) {
  const { view, run, open } = useSession()
  const [text, write] = useState(draft?.topic ?? ''),
    [scene, choose] = useState<Scenario>(draft?.scenario ?? 'research'),
    [error, setError] = useState(false),
    [starting, setStarting] = useState<'lab' | 'chat' | null>(null)
  const submitting = useRef(false)
  const [busy, setBusy] = useState(false)
  const box = useRef<HTMLTextAreaElement>(null)
  const start = (page: 'lab' | 'chat') => {
    if (submitting.current) return
    if (!text.trim()) {
      setError(true)
      box.current?.focus()
      return
    }
    // 有长期档案时，先确认本次引用哪些（队友 v2）
    if (view.state.profiles.length) setStarting(page)
    else void begin(page, [])
  }
  const begin = async (page: 'lab' | 'chat', selectedProfileIds: string[]) => {
    if (submitting.current) return false
    submitting.current = true
    setBusy(true)
    let created = false
    try {
      const result = await run({ type: 'start', topic: text, scenario: scene, selectedProfileIds })
      if (!result?.created) return false
      created = true
      open(result.created, page)
      return true
    } finally {
      // 视图过渡可能延迟卸载首页，创建成功后继续锁定到离开本页。
      if (!created) {
        submitting.current = false
        setBusy(false)
      }
    }
  }
  return (
    <div className="screen home pdf-home">
      <Plate src={plate01} />
      <h1 className="sr-only">PrismAgent</h1>
      <Bar />
      <main className="home-main">
        {/* 第二句 inline-block 整句换行；读屏与 innerText 仍是一整句 */}
        <h2 className="greet">
          做决定前，<span className="greet-q">你可能漏看了什么？</span>
        </h2>
        <div
          className={'composer home-composer' + (error ? ' invalid' : '')}
          style={{ viewTransitionName: 'composer' }}
        >
          <textarea
            ref={box}
            id="topic"
            aria-label="此刻的问题"
            autoComplete="off"
            rows={3}
            value={text}
            readOnly={busy}
            placeholder="写下正在犹豫的事，比如两个选择、一个期限、别人给你的建议"
            onChange={(e) => {
              write(e.target.value)
              setError(false)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                start('chat')
              }
            }}
          />
          <div className="composer-foot">
            <span className="hint">回车开始认知勘探，Shift + 回车换行</span>
            <button
              className="send"
              aria-label="开始认知勘探"
              disabled={busy || !text.trim()}
              onClick={() => start('chat')}
            >
              <I name="send" size={20} />
            </button>
          </div>
        </div>
        {error && (
          <p className="field-error" role="alert">
            先写下正在考虑的事，或用下面的演示场景。
          </p>
        )}
        <div className="modes">
          <button className="mode mode-explore" disabled={busy} onClick={() => start('chat')}>
            <I name="explore" size={17} />
            认知勘探：先聊聊我的情况
          </button>
          <button className="mode mode-fork" disabled={busy} onClick={() => start('lab')}>
            <I name="fork" size={17} />
            认知岔路：我已有几个选项，直接比较
          </button>
        </div>
        {view.demo && (
          <p className="examples">
            <span>没想好怎么写？试试演示场景：</span>
            {Object.values(view.scenarios).map((s) => (
              <button
                key={s.id}
                className="text-link"
                disabled={busy}
                aria-pressed={text === s.prompt}
                onClick={() => {
                  write(s.prompt)
                  choose(s.id)
                  setError(false)
                  box.current?.focus()
                }}
              >
                {s.label}
              </button>
            ))}
          </p>
        )}
        <p className="examples">
          <a className="text-link" href="./mobile/index.html">打开手机版演示</a>
        </p>
      </main>
      {starting && (
        <V2ProfileStartDialog
          profiles={view.state.profiles}
          topic={text}
          close={() => setStarting(null)}
          proceed={async (ids: string[]) => {
            const ok = await begin(starting, ids)
            if (ok) setStarting(null)
            return ok
          }}
        />
      )}
    </div>
  )
}
