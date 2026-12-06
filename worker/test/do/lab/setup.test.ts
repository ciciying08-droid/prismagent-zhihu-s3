import { evictDurableObject, runInDurableObject } from 'cloudflare:test'
import { expect, it } from 'vitest'
import { accepted, openMatter, scenes } from '../dialogue/context-fixture'
import { labMembership } from '../helpers/seed-lab'
import { uuidv7 } from '../../../src/lib/ids'

it.each(scenes)('AT08 $scenario 设置仅保存实体编号，重连仍使用同一路线和条件', async scene => {
  const f = await openMatter(scene)
  const seed = await labMembership(f, {
    routes:[{text:scene.route},{text:'另一条路线'}],
    conditions:[{label:scene.label,values:['有','无']}],
  })
  const old = await f.post({type:'setup',routes:[],conditions:[]})
  expect(old.status).toBe(400)
  expect(await old.json()).toMatchObject({error:{details:{field:'routes',reason:'use_route_command'}}})
  const command = {...seed,type:'setup'}
  const seq = (await f.snapshot()).seq, requestId = uuidv7()
  const receipt = await accepted(await f.post(command,requestId,seq))
  await evictDurableObject(f.stub)
  expect((await accepted(await f.post(command,requestId,seq))).data).toEqual(receipt.data)
  const state = await f.snapshot()
  expect(state).not.toHaveProperty('setup')
  expect(state.routes.map(r=>r.id)).toEqual(seed.routeIds)
  expect(state.conditions.map(c=>c.id)).toEqual(seed.conditionIds)
  expect(state.labReady).toBe(true)
  expect(await runInDurableObject(f.stub,(_,ctx)=>ctx.storage.sql.exec('SELECT lab_setup_json FROM matter_state').one().lab_setup_json)).toBeNull()
})
