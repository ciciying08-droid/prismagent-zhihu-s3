import { useCallback, useEffect, useRef, useState } from 'react'

interface Part {
  isFinal: boolean
  0: { transcript: string }
}
interface Ev {
  resultIndex: number
  results: ArrayLike<Part>
}
interface Rec {
  lang: string
  continuous: boolean
  interimResults: boolean
  onresult: ((e: Ev) => void) | null
  onerror: ((e: { error: string }) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
  abort(): void
}
type RecCtor = new () => Rec

function ctor(): RecCtor | undefined {
  const w = window as unknown as { SpeechRecognition?: RecCtor; webkitSpeechRecognition?: RecCtor }
  return w.SpeechRecognition ?? w.webkitSpeechRecognition
}

const denied = '没有麦克风权限，请在浏览器设置中允许。'
const reasons: Record<string, string> = {
  'not-allowed': denied,
  'service-not-allowed': denied,
  'no-speech': '没听到声音，再试一次。',
  'audio-capture': '找不到麦克风。',
  network: '语音识别需要网络连接。',
}

/** 语音输入：识别出的最终文字交给 onText；浏览器不支持时 supported 为 false。 */
export function useSpeech(onText: (text: string) => void) {
  const [listening, setListening] = useState(false),
    [interim, setInterim] = useState(''),
    [error, setError] = useState('')
  const rec = useRef<Rec | null>(null)
  const cb = useRef(onText)
  cb.current = onText
  const supported = typeof window !== 'undefined' && !!ctor()

  const stop = useCallback(() => rec.current?.stop(), [])
  const start = useCallback(() => {
    const Ctor = ctor()
    if (!Ctor || rec.current) return
    const r = new Ctor()
    r.lang = 'zh-CN'
    r.continuous = false
    r.interimResults = true
    r.onresult = (e) => {
      let live = ''
      let done = ''
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const part = e.results[i]
        if (part.isFinal) done += part[0].transcript
        else live += part[0].transcript
      }
      setInterim(live)
      if (done.trim()) cb.current(done.trim())
    }
    r.onerror = (e) => {
      if (e.error !== 'aborted') setError(reasons[e.error] ?? '语音识别出错，请重试。')
    }
    r.onend = () => {
      rec.current = null
      setListening(false)
      setInterim('')
    }
    rec.current = r
    setError('')
    try {
      r.start()
      setListening(true)
    } catch {
      rec.current = null
      setError('语音识别无法启动，请重试。')
    }
  }, [])

  useEffect(() => () => rec.current?.abort(), [])
  return { supported, listening, interim, error, start, stop }
}
