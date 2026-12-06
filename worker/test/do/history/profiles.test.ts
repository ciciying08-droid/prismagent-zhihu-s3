import { exports } from 'cloudflare:workers'
import { expect, test } from 'vitest'
import { uuidv7 } from '../../../src/lib/ids'
import { openMatter, scenes } from '../dialogue/context-fixture'

const api = 'https://prism.test/api'
async function session() {
  const response = await exports.default.fetch(api + '/session', { method: 'POST', body: '{}' })
  return response.headers.get('set-cookie')!.split(';')[0]
}

function client(cookie: string) {
  const read = async (path: string) => {
    const response = await exports.default.fetch(api + path, { headers: { cookie } })
    expect(response.status).toBe(200)
    return response.json() as Promise<any>
  }
  const command = (command: object, options: { matterId?: string; requestId?: string; expectedRevision?: number } = {}) =>
    exports.default.fetch(api + '/commands', { method: 'POST', headers: { cookie },
      body: JSON.stringify({ requestId: uuidv7(), command, ...options }) })
  return { read, command }
}

async function data(response: Response) {
  expect(response.status, response.ok ? undefined : await response.clone().text()).toBe(200)
  return (await response.json() as any).data
}

for (const scene of scenes) {
  test('AT09 ' + scene.scenario + ' 档案来源、修订和删除后保留的独立引用', async () => {
    const source = await openMatter(scene)
    const { read, command } = client(source.cookie)
    const ask = await data(await source.post({ type: 'askSlot', slot: 'experience' }))
    await source.wait(ask.taskId)
    const question = (await source.snapshot()).messages.at(-1)!
    const answer = await data(await source.post({ type: 'answer', slot: 'experience', question: question.text, text: scene.said, skip: false }))
    await source.wait(answer.taskId)
    const create = { type: 'profile', slot: 'experience', text: scene.said }
    const envelope = { matterId: source.id, requestId: uuidv7() }
    const receipt = await command(create, envelope)
    const http = await receipt.clone().json()
    const { workspaceSeq } = await data(receipt)
    const events = await exports.default.fetch(api + '/workspace/events?since=' + (workspaceSeq - 1),
      { headers: { cookie: source.cookie } })
    expect(events.status).toBe(200)
    const reader = events.body!.getReader()
    const decoder = new TextDecoder()
    let sse = ''
    try {
      while (!sse.includes('\n\n')) {
        const chunk = await reader.read()
        if (chunk.done) throw new Error('missing workspace event')
        sse += decoder.decode(chunk.value, { stream: true })
      }
    } finally { await reader.cancel() }
    const frame = sse.split('\n\n')[0]
    expect(frame).toContain('id: ' + workspaceSeq + '\nevent: workspace\n')
    const payload = JSON.parse(frame.split('\ndata: ')[1])
    expect(payload).toMatchObject({ type: 'workspace', changed: ['profiles'], seq: workspaceSeq })
    console.info('T09_PROFILE_EVIDENCE ' + JSON.stringify({ scenario: scene.scenario, request: { ...envelope, command: create }, http, sse: frame }))
    await data(await command(create, envelope))
    expect((await command(create, { ...envelope, matterId: uuidv7() })).status).toBe(409)
    const exported = await read('/me/export')
    const profile = exported.profiles[0]
    const sourceMessageId = exported.matters[0].messages.find((m: any) => m.role === 'user' && m.slot === 'experience').messageId
    expect(exported.profileRevisions).toHaveLength(1)
    expect(profile).toMatchObject({ category: 'background', sourceMatterId: source.id, sourceMessageId, revision: 1 })
    const topic = scene.topic + '的下一次选择'
    const start = { type: 'start', scenario: scene.scenario, topic, selectedProfileIds: [profile.profileId] }
    const { created } = await data(await command(start))
    await data(await command({ type: 'profileSave', id: profile.profileId, category: 'goals', text: scene.topic },
      { expectedRevision: 1 }))
    expect((await command({ type: 'profileSave', id: profile.profileId, category: 'goals', text: '并行修改' },
      { expectedRevision: 1 })).status).toBe(409)
    const revised = await read('/me/export')
    expect(revised.profileRevisions.map((r: any) => r.revisionNumber)).toEqual([1, 2])
    expect(revised.profileRevisions[1]).toMatchObject({ sourceMatterId: source.id, sourceMessageId, slot: null, text: scene.topic })
    const other = client(await session())
    expect((await other.command(start)).status).toBe(404)
    expect((await other.command(create, { matterId: source.id })).status).toBe(404)
    expect((await other.command({ type: 'removeProfile', id: profile.profileId })).status).toBe(404)
    await data(await command({ type: 'removeProfile', id: profile.profileId }))
    const after = await read('/me/export')
    expect(after.profiles).toEqual([])
    expect(after.profileRevisions).toEqual([])
    const target = after.matters.find((m: any) => m.state.matterId === created)
    expect(target.profileSnapshots).toEqual([
      expect.objectContaining({ profileId: profile.profileId, profileRevisionNumber: 1, text: scene.said, sourceMessageId }),
    ])
    const original = target.messages.find((m: any) => m.role === 'user' && m.slot === 'topic')
    const judgment = { stance: scene.route, reasons: [{ id: original.messageId, text: topic }], conditions: [], confidence: '中', next: '' }
    const saved = await data(await exports.default.fetch(api + '/matters/' + created + '/commands', { method: 'POST',
      headers: { cookie: source.cookie }, body: JSON.stringify({ requestId: uuidv7(), command: { type: 'save', judgment } }) }))
    const version = (await read('/me/export')).versions.find((v: any) => v.versionId === saved.versionId)
    expect(JSON.parse(version.snapshotJson).profiles).toEqual([expect.objectContaining({
      id: profile.profileId, revision: 1, text: scene.said, sourceMessageId, sourceMatterId: source.id,
    })])
    expect((await command(start)).status).toBe(404)
    await data(await source.post({ type: 'retractAnswer', slot: 'experience' }))
    expect((await command(create, { matterId: source.id })).status).toBe(404)
    await data(await command(create, envelope))
    expect((await read('/workspace')).data.state.profiles).toEqual([])
  }, 30_000)

  test('AT09 ' + scene.scenario + ' 自动预选、空选择和单个限制对清单的贡献', async () => {
    const cookie = await session()
    const { read, command } = client(cookie)
    await data(await command({ type: 'profileSave', category: 'constraints', text: '八周内完成' }))
    const base = { type: 'start', scenario: scene.scenario, topic: scene.topic + '，有八周的时间限制' }
    const picked = await data(await command(base))
    const empty = await data(await command({ ...base, selectedProfileIds: [] }))
    const exported = await read('/me/export')
    const pickedMatter = exported.matters.find((m: any) => m.state.matterId === picked.created)
    expect(pickedMatter.profileSnapshots).toHaveLength(1)
    expect(pickedMatter.checklist).toContainEqual(expect.objectContaining({ slot: 'limit', origin: 'profile',
      profileId: pickedMatter.profileSnapshots[0].profileId, valueText: '八周内完成' }))
    expect(exported.matters.find((m: any) => m.state.matterId === empty.created).profileSnapshots).toEqual([])
    const retract = await exports.default.fetch(api + '/matters/' + picked.created + '/commands', { method: 'POST',
      headers: { cookie }, body: JSON.stringify({ requestId: uuidv7(), command: { type: 'retractAnswer', slot: 'limit' } }) })
    await data(retract)
    const retracted = (await read('/me/export')).matters.find((m: any) => m.state.matterId === picked.created)
    expect(retracted.profileSnapshots).toEqual([])
    expect(retracted.checklist).toContainEqual(expect.objectContaining({ slot: 'limit', status: 'retracted' }))
  })

  test('AT09 ' + scene.scenario + ' 反思关联版本、修订冲突、跨访客隔离与删除', async () => {
    const source = await openMatter(scene)
    const { read, command } = client(source.cookie)
    const { messages } = (await read('/me/export')).matters[0]
    const original = messages.find((m: any) => m.role === 'user' && m.slot === 'topic')
    const { versionId } = await data(await source.post({ type: 'save', judgment: {
      stance: scene.route, reasons: [{ id: original.messageId, text: scene.topic }], conditions: [], confidence: '中', next: '',
    } }))
    const create = { type: 'profileReflect', matter: source.id, version: versionId, text: scene.said }
    const envelope = { requestId: uuidv7() }
    await data(await command(create, envelope))
    await data(await command(create, envelope))
    const workspace = (await read('/workspace')).data.state
    expect(workspace.reflections).toHaveLength(1)
    const id = workspace.reflections[0].id
    expect(workspace.reflections[0]).toMatchObject({ version: versionId, matter: source.id, topic: scene.topic, revision: 1 })
    const foreign = client(await session())
    expect((await foreign.command(create)).status).toBe(404)
    expect((await foreign.command({ type: 'profileRemoveReflection', id })).status).toBe(404)
    expect((await command(create, { matterId: uuidv7() })).status).toBe(404)
    expect((await command({ ...create, matter: uuidv7() })).status).toBe(404)
    await data(await command({ type: 'profileReflect', id, text: '已实地核实' }, { expectedRevision: 1 }))
    expect((await command({ type: 'profileReflect', id, text: '并行修改' }, { expectedRevision: 1 })).status).toBe(409)
    const note = (await read('/workspace')).data.state.reflections[0]
    expect(note).toMatchObject({ text: '已实地核实', revision: 2, matter: source.id, version: versionId })
    await data(await command({ type: 'profileRemoveReflection', id }))
    expect((await read('/me/export')).reflections).toEqual([])
    await data(await command(create))
    await data(await command({ type: 'deleteVersion', id: versionId }))
    expect((await read('/me/export')).reflections).toEqual([])
  })
}
