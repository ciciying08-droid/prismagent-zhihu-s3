import { useEffect, useRef, type ReactNode } from 'react'
import { I } from './art'
// Nested editors share the page scroll lock, including when navigation closes both.
let openDialogs = 0
let previousOverflow = ''
export function Dialog({
  title,
  close,
  children,
  mode = 'modal',
}: {
  title: string
  close: () => void
  children?: ReactNode
  mode?: 'modal' | 'drawer' | 'history' | 'bubble'
}) {
  const box = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const el = box.current!,
      prior = document.activeElement as HTMLElement | null
    el.showModal()
    if (openDialogs++ === 0) {
      previousOverflow = document.body.style.overflow
      document.body.style.overflow = 'hidden'
    }
    return () => {
      el.close()
      if (--openDialogs === 0) document.body.style.overflow = previousOverflow
      if (prior?.isConnected) prior.focus({ preventScroll: true })
    }
  }, [])
  return (
    <dialog
      ref={box}
      className={'dialog ' + mode}
      aria-label={title}
      onCancel={(e) => {
        e.stopPropagation()
        e.preventDefault()
        close()
      }}
      onClick={(e) => {
        if (e.target === box.current) {
          const rect = box.current!.getBoundingClientRect()
          if (
            e.clientX < rect.left ||
            e.clientX > rect.right ||
            e.clientY < rect.top ||
            e.clientY > rect.bottom
          )
            close()
        }
      }}
    >
      <div className="dialog-head">
        <h2>{title}</h2>
        <button className="icon-btn" aria-label="关闭" onClick={close}>
          <I name="close" />
        </button>
      </div>
      {children}
    </dialog>
  )
}
