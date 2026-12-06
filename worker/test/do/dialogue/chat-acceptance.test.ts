// T-CHAT 验收（ENG-05）：A1 对话改为工具模式 agent 循环（只有 ask_user）。
// 这些用例先在旧实现上确认失败，再实现。
import { runInDurableObject } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import type { A1Chat } from '@prism/shared'
import { completionFrames, fakeCompletion, sampleOutput, textFrames } from '../../../src/ai/fake'
import { accepted, openMatter, scenes } from './context-fixture'

vi.mock('../../../src/ai/fake', { spy: true })
afterEach(() => vi.restoreAllMocks())

type Payload = { model: string; messages: { role: string; content?: string; reasoning_content?: string; tool_calls?: unknown[] }[];
  thinking?: unknown; reasoning_effort?: string; tool_choice?: unknown; max_tokens?: number
  tools?: { function: { name: string; strict?: boolean } }[] }
type Spec = Parameters<typeof sampleOutput>[0]
const chat = (spec: Spec, patch: Partial<A1Chat> = {}) => ({ ...sampleOutput(spec) as A1Chat, ...patch })
const utterance = (spec: Spec) => (spec.state as { utteranceId?: string }).utteranceId!
const text = (payload: Payload) => payload.messages.map(m => m.content ?? '').join('\n')

async function answer(f: Awaited<ReturnType<typeof openMatter>>, value: string) {
  const q = (await f.snapshot()).messages.at(-1)!
  expect(q).toMatchObject({ role: 'ai', kind: 'question', done: true })
  const receipt = await accepted(await f.post({ type: 'answer', question: q.text, text: value, skip: false }))
  await f.wait(receipt.data.taskId)
  return receipt.data.taskId
}

it('AT-CHAT-1 完整对话历史进入上下文（transcript），第 13 问时仍能看到第 4 问，提示词要求不重复提问', async () => {
  const f = await openMatter(scenes[0])
  let turn = 0
  let last: Payload | undefined
  vi.mocked(fakeCompletion).mockImplementation((spec, payload) => {
    last = payload as Payload
    turn += 1
    const title = turn === 4 ? '手头的事多久告一段落？' : '第' + turn + '问：还有哪些考虑？'
    return completionFrames(spec, chat(spec, { next_question: { slot:'none',title, why: '了解背景', options: [], multi: false } }))
  })
  for (let i = 1; i <= 12; i++) await answer(f, '回答第' + i + '轮')
  const prompt = text(last!)
  expect(last!.messages[1].role).toBe('user')
  expect(last!.messages[1].content).toContain('<transcript>')
  // 旧实现只带最近 7 条用户原话、看不到自己问过的问题。
  expect(prompt).toContain('手头的事多久告一段落？')
  expect(prompt).toContain('回答第1轮')
  expect(prompt).toContain('回答第4轮')
  expect(prompt).toContain('第11问：还有哪些考虑？')
  expect(last!.messages[0].content).toMatch(/不(要|得)重复/)
}, 60_000)

it('AT-CHAT-2 用户答「没有/不确定」记为 none/unsure 笔记，写入 checklist_item(origin=note)，下一轮上下文标明不再追问', async () => {
  const f = await openMatter(scenes[1])
  vi.mocked(fakeCompletion).mockImplementation(spec => completionFrames(spec, chat(spec, {
    ledger_ops: [{ op:'mark_none',slot:'limit',route_quote:'',route_id:'',label:'',detail:'',quote:'其实没什么具体担心',
      source_message_id:utterance(spec),condition:{label:'',values:[],effects:[]} }],
  })))
  await answer(f, '其实没什么具体担心')
  const snapshot = await f.snapshot()
  expect(snapshot.known.limit).toBe('其实没什么具体担心')
  expect(snapshot.knownNotes?.limit).toMatchObject({ status: 'none', turn: 1 })
  await runInDurableObject(f.stub, (_, ctx) => {
    expect(ctx.storage.sql.exec("SELECT origin,note_status FROM checklist_item WHERE slot='limit'").one())
      .toEqual({ origin: 'note', note_status: 'none' })
  })
  let next: Payload | undefined
  vi.mocked(fakeCompletion).mockImplementation((spec, payload) => {
    next = payload as Payload
    return completionFrames(spec, chat(spec, {
      ledger_ops: [{ op:'mark_unsure',slot:'deadline',route_quote:'',route_id:'',label:'',detail:'',quote:'我还不确定什么时候要定下来',
        source_message_id:utterance(spec),condition:{label:'',values:[],effects:[]} }],
    }))
  })
  await answer(f, '我还不确定什么时候要定下来')
  expect(next!.messages[1].content).toMatch(/"slot":"limit"[^}]*"status":"none"/)
  expect((await f.snapshot()).knownNotes?.deadline).toMatchObject({ status: 'unsure', turn: 2 })
}, 30_000)

it('AT-CHAT-3 用实际保存的分数开放剖面和就绪提示', async () => {
  const f = await openMatter(scenes[0])
  const reflection = '已经可以生成认知剖面了，也可以继续聊。'
  vi.mocked(fakeCompletion).mockImplementation(spec => {
    if (!spec.chat) return completionFrames(spec, sampleOutput(spec))
    expect(spec.task).toContain('约 6 轮')
    return completionFrames(spec, chat(spec, {
      understanding: 100, understanding_reason: '已说明要比较的两条路。', reflection, notes: [],
      ledger_ops: [{op:'add_route',slot:'',route_quote:'',route_id:'',label:'产品方向',detail:'',quote:'产品',
        source_message_id:utterance(spec),condition:{label:'',values:[],effects:[]}}],
    }))
  })
  await answer(f, '产品和运营两个方向')
  const early = await f.snapshot()
  expect(early.understanding).toBeLessThan(60)
  expect(early.routeLedger).toContainEqual(expect.objectContaining({ status: 'accepted' }))
  expect(early.messages.at(-1)?.reflection).toBeUndefined()
  expect((await f.post({ type: 'board' })).status).toBe(422)
  await answer(f, '还没想好理由')
  await answer(f, '想比较两条路的成长空间')
  const snapshot = await f.snapshot()
  expect(snapshot.understanding).toBeGreaterThanOrEqual(60)
  expect(snapshot.known.reason).toBeUndefined()
  expect(snapshot.understandingEnough).toBe(true)
  expect(snapshot.messages.at(-1)?.reflection).toBe(reflection)
  expect((await f.post({ type: 'board' })).status).toBe(200)
}, 30_000)

it('AT-CHAT-4 两次提交都无效时不插入模板问题，显示「这一轮没想好」并可重试；日志不含用户原话', async () => {
  const f = await openMatter(scenes[1])
  const logged: string[] = []
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')) })
  }
  vi.mocked(fakeCompletion).mockImplementation(spec => completionFrames(spec, chat(spec, {
    next_question: { slot:'none',title: '你打算怎么界定', why: '', options: [], multi: false },
  })))
  const secret = '导师说我的问卷样本可能不够独特'
  await answer(f, secret)
  const failed = (await f.snapshot()).messages.at(-1)!
  expect(failed).toMatchObject({ role: 'ai', kind: 'note', done: true, retry: true, text: '这一轮没想好，请重试。' })
  expect((await f.snapshot()).messages.filter(m => m.role === 'ai' && /能再说具体一点吗|你现在最想弄清楚什么/.test(m.text))).toEqual([])
  expect(logged.join('\n')).not.toContain(secret)
  vi.mocked(fakeCompletion).mockImplementation(spec => completionFrames(spec, chat(spec)))
  const retry = await accepted(await f.post({ type: 'continueChat' }))
  await f.wait(retry.data.taskId)
  expect((await f.snapshot()).messages.at(-1)).toMatchObject({ role: 'ai', kind: 'question', done: true })
}, 30_000)

it('AT-CHAT-5 工具模式 agent 循环：思考开启、tool_choice auto；只输出文字时追加一次提示并回传 reasoning_content', async () => {
  const f = await openMatter(scenes[0])
  const payloads: Payload[] = []
  vi.mocked(fakeCompletion).mockImplementation((spec, payload) => {
    payloads.push(payload as Payload)
    return payloads.length === 1 ? textFrames('先梳理用户的两条路', '我想先确认一下。')
      : completionFrames(spec, chat(spec, { next_question: { slot:'none',title: '你说的“不对劲”主要来自哪件事？', why: '', options: [], multi: false } }))
  })
  await answer(f, '最近总觉得哪里不对劲')
  expect(payloads).toHaveLength(2)
  const [first, second] = payloads
  expect(first).toMatchObject({ thinking: { type: 'enabled' }, reasoning_effort: 'high', tool_choice: 'auto', max_tokens: 8000 })
  expect(first.tools?.map(t => [t.function.name, t.function.strict])).toEqual([['ask_user', true]])
  expect(second.messages.slice(0, first.messages.length)).toEqual(first.messages)
  const tail = second.messages.slice(first.messages.length)
  expect(tail[0]).toMatchObject({ role: 'assistant', reasoning_content: '先梳理用户的两条路' })
  expect(tail.at(-1)).toMatchObject({ role: 'user', content: '请调用 ask_user 提交本轮问题。' })
  expect((await f.snapshot()).messages.at(-1)).toMatchObject({ kind: 'question', text: '你说的“不对劲”主要来自哪件事？' })

  // 每次尝试最多两次「只输出文字」，随后按失败重试；整轮不超过两次尝试。
  payloads.length = 0
  vi.mocked(fakeCompletion).mockImplementation((_spec, payload) => {
    payloads.push(payload as Payload)
    return textFrames('还在想', '嗯。')
  })
  await answer(f, '主要是怕选错')
  expect(payloads.length).toBe(4)
  expect((await f.snapshot()).messages.at(-1)).toMatchObject({ kind: 'note', retry: true })
}, 30_000)
