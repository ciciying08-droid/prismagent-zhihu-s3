import { useEffect, useRef } from 'react'

export function Notice({ text }: { text: string }) {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const entry = box.current
    if (!entry || !text) return
    entry.showPopover?.()
    return () => {
      entry.hidePopover?.()
    }
  }, [text])
  if (!text) return null
  return (
    <div role="status" ref={box} popover="manual" className="toast">
      {text}
    </div>
  )
}
