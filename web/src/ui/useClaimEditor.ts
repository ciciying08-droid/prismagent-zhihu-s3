import { useEffect, useRef, useState } from 'react'
import type { TopicChangeType } from './ledger'
import { ApiError } from '../api/remote'
import { useSession } from './context'

/** A draft keeps the revision of the text the user saw when they opened the editor. */
export function useClaimEditor() {
  const { m, run, refreshMatter, notify } = useSession()
  const [draft, setDraft] = useState<{text:string; revision:number; changeType?:TopicChangeType} | null>(null)
  const [conflict, setConflict] = useState<{topic:string; topicRevision:number} | null>(null)
  const [saving, setSaving] = useState(false)
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [m?.id])

  function close() {
    pending.current?.abort()
    pending.current = null
    setDraft(null)
    setConflict(null)
    setSaving(false)
  }
  async function save() {
    if (!draft?.text.trim() || !draft.changeType || pending.current) return
    const job = new AbortController()
    pending.current = job
    setSaving(true)
    try {
      const result = await run({type:'editClaim', text:draft.text, changeType:draft.changeType}, conflict?.topicRevision ?? draft.revision)
      if (result && !job.signal.aborted) close()
    } catch (error) {
      if (job.signal.aborted) return
      if (error instanceof ApiError && error.status === 409 && error.code === 'REVISION_CONFLICT') {
        try {
          const latest = await refreshMatter(job.signal)
          if (!job.signal.aborted) setConflict({topic:latest.topic, topicRevision:latest.topicRevision})
        } catch (refreshError) {
          if (!job.signal.aborted) notify(refreshError instanceof Error ? refreshError.message : String(refreshError))
        }
      } else notify(error instanceof Error ? error.message : String(error))
    } finally {
      if (pending.current === job) {
        pending.current = null
        setSaving(false)
      }
    }
  }
  return {
    draft, conflict, saving, close, save,
    open: () => { if (m) setDraft({text:m.topic, revision:m.topicRevision}) },
    choose: (changeType:TopicChangeType) => setDraft(current => current && {...current,changeType}),
    write: (text:string) => setDraft(current => current && {...current,text}),
  }
}
