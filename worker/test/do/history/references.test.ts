import { labMembership } from '../helpers/seed-lab'
import { expect, it } from 'vitest'
import { cases, referenceFixture } from './reference-fixture'
import { uuidv7 } from '../../../src/lib/ids'
import { matterEvents } from '../helpers/matter-events'

it.each(cases)('AT09 $scenario 授权、复用、带入条件、撤权及旧游标', async (example) => {
  const { source, cookie, matterId, command } = await referenceFixture(example)
  const read = async (since?: number) => {
    for await (const frame of matterEvents(cookie, matterId, since)) if (frame.type === 'snapshot') return frame.matter
    throw Error('missing snapshot')
  }
  expect((await read()).references).toEqual([])
  expect((await command({ type: 'reference', version: uuidv7() })).status).toBe(404)
  const req = uuidv7(),
    ref = { type: 'reference', version: source }
  expect((await command(ref, req)).status).toBe(200)
  expect((await command(ref)).status).toBe(200)
  const opened = await read()
  expect(opened.references).toHaveLength(1)
  const id = opened.references[0].id
  expect(opened.references[0]).toMatchObject({
    reasons: [{ id: 'r', text: example.before }],
    conditions: [{ id: 'c', text: '安排已确认' }],
  })
  expect(opened.clues.filter((node: { ref?: string }) => node.ref === id)).toHaveLength(1)
  const use = { type: 'useReference', id, condition: 'c' }
  expect((await command({ ...use, condition: 'unknown' })).status).toBe(404)
  expect((await command(use)).status).toBe(200)
  expect((await command(use)).status).toBe(200)
  expect((await read()).conditions.filter((c: { ref?: string }) => c.ref === id)).toHaveLength(1)
  const revoke = { type: 'revoke', id },
    revokeRequest = uuidv7()
  expect((await command(revoke, revokeRequest)).status).toBe(200)
  expect((await command(revoke, revokeRequest)).status).toBe(200)
  const cleaned = await read(opened.seq)
  expect(cleaned.references).toEqual([])
  expect(cleaned.conditions.some((c: { ref?: string }) => c.ref === id)).toBe(false)
  expect(JSON.stringify(cleaned.clues)).not.toContain(example.before)
  expect((await command(use)).status).toBe(404)
  await command(ref, req)
  expect((await read()).references).toEqual([])
})

it.each(cases)('AT09 $scenario 删除时间机器节点撤销授权，丢回包重放', async (example) => {
  const { source, cookie, matterId, command } = await referenceFixture(example)
  expect((await command({ type: 'reference', version: source })).status).toBe(200)
  let node = ''
  for await (const frame of matterEvents(cookie, matterId))
    if (frame.type === 'snapshot') {
      node = frame.matter.clues.find((clue) => clue.ref)!.id
      break
    }
  const req = uuidv7(),
    remove = { type: 'clue', op: 'remove', id: node }
  expect((await command(remove, req)).status).toBe(200)
  expect((await command(remove, req)).status).toBe(200)
  expect((await command({ type: 'revoke', id: node }, req)).status).toBe(409)
  for await (const frame of matterEvents(cookie, matterId))
    if (frame.type === 'snapshot') {
      expect(frame.matter.references).toEqual([])
      break
    }
})


it.each(cases)('AT09 $scenario 撤权清理途中的条件且拒绝重新选择已撤销编号', async example => {
  const {source,cookie,matterId,bindings,command}=await referenceFixture(example)
  const granted=await command({type:'reference',version:source})
  const {data:{id:ref}}=await granted.json() as {data:{id:string}}
  const used=await command({type:'useReference',id:ref,condition:'c'})
  const {data:{id}}=await used.json() as {data:{id:string}}
  const local=await labMembership({stub:bindings.MATTERS.getByName(matterId),id:matterId},{
    routes:[{text:'甲'},{text:'乙'}],conditions:[{label:'自己的条件',values:['是','否']}],
  })
  const read=async()=>{
    for await (const frame of matterEvents(cookie,matterId)) if(frame.type==='snapshot') return frame.matter
    throw Error('missing snapshot')
  }
  const setup={...local,type:'setup',conditionIds:[...local.conditionIds,id]}
  expect((await command(setup,undefined,(await read()).seq)).status).toBe(200)
  expect((await command({type:'revoke',id:ref})).status).toBe(200)
  const state=await read()
  expect(state.conditions.map(c=>c.id)).toEqual(local.conditionIds)
  expect(state).not.toHaveProperty('setup')
  for(const type of ['setup','configure']) {
    expect((await command({...setup,type},undefined,state.seq)).status).toBe(404)
  }
})

it.each(cases)('AT09 $scenario 两条长理由按原文引用', async (example) => {
  const { source, cookie, matterId, command } = await referenceFixture(example, { longReasons: true })
  expect((await command({ type: 'reference', version: source })).status).toBe(200)
  for await (const frame of matterEvents(cookie, matterId))
    if (frame.type === 'snapshot') {
      expect(frame.matter.references[0].reasons.map((n) => n.text)).toEqual([
        example.before.repeat(200),
        example.after.repeat(200),
      ])
      break
    }
})
