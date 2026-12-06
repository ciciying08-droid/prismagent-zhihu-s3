import { configureFixture } from '../helpers/seed-lab'
import { scenarioGuides } from '@prism/shared/domain/scenarios'
import { runInDurableObject, abortAllDurableObjects } from 'cloudflare:test'
import { it, expect } from 'vitest'
import { accepted, openMatter, scenes } from '../dialogue/context-fixture'
import { matterEvents } from '../helpers/matter-events'
import { uuidv7 } from '../../../src/lib/ids'

for (const scene of scenes) {
  const config = { type: 'configure', routes: [{ id: 'a', text: scene.route }, { id: 'b', text: '备选方案' }],
    conditions: [scene.label, '时间许可'].map((label, i) => ({ id: 'c' + i, label, values: ['成立', '未成立'], verified: 1 })) }

  it(scene.scenario + ' 正式配置分配稳定编号，只采信已有事实，重配按选项原文迁移', async () => {
    const f = await openMatter(scene)
    await accepted(await configureFixture(f, config))
    const state = await f.snapshot()
    const [first] = state.conditions
    expect(first).toMatchObject({ label: scene.label, verified: null, revision: 1 })
    expect(first.id).toBe(state.labCandidates?.find(c => c.text === scene.label)?.id ?? first.id)
    expect(state.labReady).toBe(true)
    await accepted(await f.post({ type: 'correct', condition: first.id, value: 1 }, undefined, 1))
    await accepted(await f.post({ type:'condition', op:'edit', id:first.id, label:first.label, values:['未成立','成立'] }, undefined, 2))
    const changed = await f.snapshot()
    expect(changed.conditions[0]).toMatchObject({ id: first.id, verified: 0, revision: 3 })
    expect(changed.corrections[0].value).toBe(0)
    expect(changed.facts[first.id].verified).toBe(0)
  })

  it(scene.scenario + ' 拨值前检查就绪，拨动周数和假设零模型调用', async () => {
    const f = await openMatter({ ...scene, topic: scenarioGuides[scene.scenario].prompt })
    const metric = scene.scenario === 'career' ? 'mentor' : 'write'
    const set = { type: 'labValue', id: 'metric/' + metric, value: 100 }
    expect((await f.post(set)).status).toBe(422)
    await accepted(await configureFixture(f, config))
    const { conditions: [c] } = await f.snapshot()
    await accepted(await f.post(set))
    await accepted(await f.post({ type: 'labValue', id: c.id, value: 1 }))
    const state = await f.snapshot()
    expect(state.metrics[metric]).toBe(scene.scenario === 'career' ? 20 : 8)
    expect(state.values[c.id]).toBe(1)
    expect(state.facts).toEqual({})
    expect((await f.post({ type: 'labValue', id: c.id, value: 2 })).status).toBe(400)
    await accepted(await f.post({ type: 'correct', condition: c.id, value: 0 }, undefined, c.revision))
    expect((await f.post({ type: 'labValue', id: c.id, value: 1 })).status).toBe(422)
    expect(await runInDurableObject(f.stub, (_,ctx) => ctx.storage.sql.exec('SELECT COUNT(*) n FROM gen_task').one().n)).toBe(1)
  })

  it(scene.scenario + ' 保存后先收到冻结快照，再收到解释，按旧假设重算且请求重放去重', async () => {
    const f = await openMatter(scene)
    const save = { type: 'labSaveScenario', name: '原情景' }
    expect((await f.post(save)).status).toBe(422)
    await accepted(await configureFixture(f, config))
    const { conditions: [first, second] } = await f.snapshot()
    await accepted(await f.post({ type: 'labValue', id: second.id, value: 0 }))
    const receipt = await accepted(await f.post(save))
    await f.wait(receipt.data.taskId)
    const frames = []
    for await (const frame of matterEvents(f.cookie, f.id, receipt.data.seq - 1)) {
      expect(frame.type).toBe('patch')
      if (frame.type === 'patch' && frame.set.pins) frames.push(frame.set.pins)
      if (frames.length === 2) break
    }
    expect(frames[0][0].explanation).toBeUndefined()
    const original = frames[1][0]
    expect(original.explanation).toBeTruthy()
    const derived = { ...save, name: '新情景', base: original.id }
    expect((await f.post(derived)).status).toBe(422)
    await accepted(await f.post({ type: 'correct', condition: first.id, value: 1 }, undefined, first.revision))
    await accepted(await f.post({ type: 'labValue', id: second.id, value: 1 }))
    const rid = uuidv7()
    const result = await accepted(await f.post(derived, rid))
    expect((await accepted(await f.post(derived, rid))).data).toEqual(result.data)
    await f.wait(result.data.taskId)
    expect(await runInDurableObject(f.stub, (_,ctx) => ctx.storage.sql.exec("SELECT COUNT(*) n FROM gen_task WHERE call_kind='A5'").one().n)).toBe(2)
    await abortAllDurableObjects()
    const { pins } = await f.snapshot()
    expect(pins).toHaveLength(2)
    expect(pins[0]).toMatchObject(original)
    expect(pins[1]).toMatchObject({ base: original.id, values: { [first.id]: 1, [second.id]: 0 } })
    expect((await f.post({ ...derived, base: uuidv7() })).status).toBe(404)
  })
}
