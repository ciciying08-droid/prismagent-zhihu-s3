import { exports } from 'cloudflare:workers'
import { expect } from 'vitest'
import type { Matter, Clue, Message } from '@prism/shared/domain/types'
import type { MatterEvent } from '@prism/shared'

type Frame = Exclude<MatterEvent<Matter, Message, Clue>,{type:'thinking'}>

export async function* matterEvents(cookie: string, matterId: string, since?: number, headerCursor=false): AsyncGenerator<Frame> {
  const url = 'https://prism.test/api/matters/' + matterId + '/events'
  const response = await exports.default.fetch(since === undefined || headerCursor ? url : url + '?since=' + since, { headers: { cookie, ...(headerCursor ? {'last-event-id':String(since)} : {}) } })
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toContain('text/event-stream')
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      buffer += decoder.decode(part.value, { stream: true })
      let boundary = buffer.indexOf('\n\n')
      while (boundary >= 0) {
        const lines = buffer.slice(0, boundary).split('\n')
        buffer = buffer.slice(boundary + 2)
        const data = lines.find(line => line.startsWith('data: '))
        if (data) {
          const frame: MatterEvent<Matter,Message,Clue> = JSON.parse(data.slice(6))
          expect(lines).toContain('event: ' + frame.type)
          if (frame.type==='thinking') expect(lines.some(line=>line.startsWith('id:'))).toBe(false)
          else {
            expect(lines).toContain('id: ' + frame.seq)
            yield frame
          }
        }
        boundary = buffer.indexOf('\n\n')
      }
    }
  } finally { await reader.cancel() }
}

// Exercise the browser's actual SSE schema and cursor logic against the Worker response.
export async function clientFrame(m: { cookie: string; id: string }, since: number) {
  const { createRemoteClient } = await import('../../../../web/src/api/remote.ts' as string)
  const remote = createRemoteClient({ base: 'https://prism.test/api', whenVisible: async () => {},
    fetch: (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers)
      headers.set('cookie', m.cookie)
      return exports.default.fetch(url, { ...init, headers })
    } })
  const ctl = new AbortController()
  try { for await (const frame of remote.watch(m.id, since, ctl.signal)) return frame }
  finally { ctl.abort() }
  throw Error('客户端未接收事项事件')
}
