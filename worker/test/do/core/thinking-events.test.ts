import { runInDurableObject } from 'cloudflare:test'
import type { ThinkingEvent } from '@prism/shared'
import { expect, test } from 'vitest'
import { appendMatterEvent, matterSse } from '../../../src/modules/b1/core/events'
import { openMatter } from '../dialogue/context-fixture'

test('临时思考事件没有游标，断开后不会从新的订阅或 event_log 重播',async()=>{
  const matter=await openMatter({scenario:'research',topic:'选择论文方向'})
  await runInDurableObject(matter.stub,async(_,ctx)=>{
    const sql=ctx.storage.sql, decoder=new TextDecoder()
    const callbacks=new Set<(event:ThinkingEvent)=>void>()
    const open=(since?:number)=>matterSse(sql,matter.id,since,{
      heartbeatMs:260,
      onThinking(fn){callbacks.add(fn);return ()=>{callbacks.delete(fn)}},
    }).body!.getReader()
    const first=open()
    expect(decoder.decode((await first.read()).value)).toContain('event: snapshot')
    let before=sql.exec('SELECT seq_high FROM matter_state WHERE matter_id=?',matter.id).one().seq_high
    for (const listener of callbacks) listener({type:'thinking',message:'probe',offset:0,chunk:'临时展示一段中文'})
    const chunk=decoder.decode((await first.read()).value)
    expect(chunk).toContain('event: thinking')
    expect(chunk).not.toContain('id:')
    expect(JSON.parse(chunk.split('data: ')[1])).not.toHaveProperty('seq')
    expect(sql.exec('SELECT seq_high FROM matter_state WHERE matter_id=?',matter.id).one().seq_high).toBe(before)
    expect(sql.exec("SELECT COUNT(*) AS n FROM event_log WHERE event_type='thinking' OR payload_json LIKE '%临时展示一段中文%'").one().n).toBe(0)
    await first.cancel()
    expect(callbacks.size).toBe(0)
    const next=open(Number(before))
    expect(decoder.decode((await next.read()).value)).not.toContain('临时展示一段中文')
    await next.cancel()
  })
})

test('同一批 SSE 先发占位或重试清空，再发思考，最后发定稿', async () => {
  const matter = await openMatter({ scenario: 'research', topic: '选择论文方向' })
  await runInDurableObject(matter.stub, async (_, ctx) => {
    const sql = ctx.storage.sql, decoder = new TextDecoder()
    let thinking: ((event: ThinkingEvent) => void) | undefined
    const reader = matterSse(sql, matter.id, undefined, {
      onThinking(listener) { thinking = listener; return () => { thinking = undefined } },
    }).body!.getReader()
    try {
      expect(decoder.decode((await reader.read()).value)).toContain('event: snapshot')
      const message = 'probe'
      const write = (text: string, done = false) => appendMatterEvent(sql, matter.id, 'message', {
        message: { id: message, role: 'ai', place: 'chat', kind: 'question', text, done },
      })
      write('')
      thinking!({ type: 'thinking', message, offset: 0, chunk: '第一遍思考。' })
      thinking!({ type: 'thinking', message, done: true, ms: 10 })
      write('')
      thinking!({ type: 'thinking', message, offset: 0, chunk: '第二遍思考。' })
      thinking!({ type: 'thinking', message, done: true, ms: 10 })
      write('最终问题？', true)

      const received = []
      for (let i = 0; i < 7; i++) {
        const frame = decoder.decode((await reader.read()).value)
        const event = JSON.parse(frame.split('data: ')[1])
        received.push(event.type === 'message' ? event.message.text : event.chunk ?? '思考结束')
      }
      expect(received).toEqual(['', '第一遍思考。', '思考结束', '', '第二遍思考。', '思考结束', '最终问题？'])
    } finally { await reader.cancel() }
  })
})
