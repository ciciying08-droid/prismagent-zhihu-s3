import { runInDurableObject } from 'cloudflare:test'
import type { openMatter } from '../dialogue/context-fixture'
import { putRoute } from '../../../src/modules/b5/route-ledger'
import { putCondition } from '../../../src/modules/b5/condition-ledger'

type Fixture = Awaited<ReturnType<typeof openMatter>>
type LabSeed = {
  routes: readonly { text: string }[]
  conditions: readonly { label: string; values: readonly string[] }[]
}

// Arrange pre-existing entities independently of the public membership command under test.
export async function labMembership(f: Pick<Fixture, 'stub' | 'id'>, seed: LabSeed) {
  return runInDurableObject(f.stub, (_, ctx) => {
    const sql = ctx.storage.sql, now = Date.now()
    const routeIds = seed.routes.map(({ text: label }) => putRoute(sql, f.id, now, {label, status:'accepted', origin:'user'}))
    const conditionIds = seed.conditions.map(({ label, values: [a,b] }) =>
      putCondition(sql,f.id,now,{label,values:[a,b],status:'accepted',origin:'user',effects:[]}))
    return {type:'configure', routeIds, conditionIds}
  })
}

export async function configureFixture(f: Fixture, seed: LabSeed) {
  const command = await labMembership(f, seed)
  return f.post(command, undefined, (await f.snapshot()).seq)
}
