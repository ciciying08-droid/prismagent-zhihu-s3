import { env, exports } from 'cloudflare:workers'
import { abortAllDurableObjects, runInDurableObject } from 'cloudflare:test'
import { expect, it } from 'vitest'
import type { Env } from '../../../src/env'
import { uuidv7 } from '../../../src/lib/ids'
import { accepted, openMatter, scenes } from './context-fixture'
import { clientFrame } from '../helpers/matter-events'

async function workspace(cookie: string) {
  const response = await exports.default.fetch('https://prism.test/api/workspace', { headers: { cookie } })
  expect(response.status).toBe(200)
  const { data } = await response.json() as { data: { state: { revision: number; matters: { id: string; topic: string }[] } } }
  return data.state
}

for (const scene of scenes) {
  it(scene.scenario + ' 改写主张后清单、续传、目录和重开一致，重放不重复生效', async () => {
    const f = await openMatter(scene)
    await accepted(await f.post({type:'route',op:'add',label:scene.route},undefined,0))
    const question = (await f.snapshot()).messages!.filter(m => m.kind === 'question').at(-1)!
    const answer = await accepted(await f.post({ type: 'answer', question: question.text, slot: question.slot, text: scene.route, skip: false }))
    await f.wait(answer.data.taskId)
    const before = await f.snapshot()
    expect(Object.keys(before.known).length).toBeGreaterThan(1)
    const start = await workspace(f.cookie)
    const text = scene.topic + '，优先考虑' + scene.label
    const command = { type: 'editClaim', changeType: 'wording', text }
    const requestId = uuidv7()
    const receipt = await accepted(await f.post(command, requestId, 1))
    const expected = { topic: text, topicRevision: 2, known: { ...before.known, topic: text } }
    expect(await clientFrame(f, before.seq)).toMatchObject({ type: 'patch', seq: receipt.data.seq, set: expected })
    expect((await accepted(await f.post(command, requestId, 1))).data).toEqual(receipt.data)
    expect((await f.post(command, uuidv7(), 1)).status).toBe(409)
    await abortAllDurableObjects()
    expect(await f.snapshot()).toMatchObject({ ...expected, seq: receipt.data.seq })
    const directory = await workspace(f.cookie)
    expect(directory.matters).toContainEqual(expect.objectContaining({ id: f.id, topic: text }))
    expect(directory.revision).toBe(start.revision + 1)
    await runInDurableObject((env as unknown as Env).MATTERS.getByName(f.id), (_, ctx) => {
      expect(ctx.storage.sql.exec('SELECT original_topic FROM matter_state').one().original_topic).toBe(scene.topic)
      expect(ctx.storage.sql.exec("SELECT origin,source_message_id FROM checklist_item WHERE slot='topic'").one())
        .toEqual({ origin: 'claim_edit', source_message_id: null })
    })
  })
}

it('主张遵守事项存储的 500 字边界，无效编辑不消耗修订号', async () => {
  const f = await openMatter(scenes[0])
  expect((await f.post({ type: 'editClaim', changeType: 'wording', text: '字'.repeat(501) }, uuidv7(), 1)).status).toBe(400)
  const longest = '🟢'.repeat(500)
  await accepted(await f.post({ type: 'editClaim', changeType: 'wording', text: longest }, uuidv7(), 1))
  expect((await workspace(f.cookie)).matters[0].topic).toBe(longest)
})

it('旧版已编辑事项用干净快照续传，目录补送可在重启后完成', async () => {
  const f = await openMatter(scenes[1])
  const before = await f.snapshot()
  const topic = '比较两组样本的可访问性'
  await runInDurableObject(f.stub, (_, ctx) => {
    ctx.storage.sql.exec('UPDATE matter_state SET topic=?,topic_revision=2 WHERE matter_id=?', topic, f.id)
  })
  await abortAllDurableObjects()
  const restored = await f.snapshot(before.seq)
  expect(restored.seq).toBeGreaterThan(before.seq)
  expect(restored).toMatchObject({ topic, topicRevision: 2, known: { topic } })
  const matter = (env as unknown as Env).MATTERS.getByName(f.id)
  await runInDurableObject(matter, async (instance, ctx) => {
    await instance.alarm!()
    expect(ctx.storage.sql.exec("SELECT payload_json,status FROM cross_store_job WHERE kind='mirror_matter'").one())
      .toEqual({ payload_json: JSON.stringify({ matterId: f.id }), status: 'done' })
  })
  expect((await workspace(f.cookie)).matters[0].topic).toBe(topic)
})

it('丢失目录回执后重试只通知一次，迟到的旧修订不覆盖新主张', async () => {
  const f = await openMatter(scenes[0])
  const first = '比较转岗和留任', second = '先核实转岗名额'
  await accepted(await f.post({ type: 'editClaim', changeType: 'wording', text: first }, uuidv7(), 1))
  const id = uuidv7(), command = { type: 'editClaim', changeType: 'wording', text: second }
  const result = await accepted(await f.post(command, id, 2))
  const before = await workspace(f.cookie)
  const owner = await runInDurableObject(f.stub, (_, ctx) => {
    // Simulate a lost acknowledgement after the visitor committed revision 3.
    ctx.storage.sql.exec("UPDATE cross_store_job SET status='pending' WHERE kind='mirror_matter'")
    return String(ctx.storage.sql.exec('SELECT user_id FROM matter_state').one().user_id)
  })
  await abortAllDurableObjects()
  const visitor = (env as unknown as Env).VISITORS.getByName(owner)
  const stale = await visitor.fetch('https://visitor/mirror-topic', { method: 'POST',
    body: JSON.stringify({ matterId: f.id, topic: first, revision: 2 }) })
  expect(stale.status).toBe(200)
  expect((await accepted(await f.post(command, id, 2))).data).toEqual(result.data)
  expect(await workspace(f.cookie)).toEqual(before)
  expect(before.matters[0].topic).toBe(second)
})
