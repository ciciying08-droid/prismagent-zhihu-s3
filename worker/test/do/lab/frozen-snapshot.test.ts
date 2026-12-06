import { pinStatus } from '@prism/shared/domain/rules'
import { readFrozenSnapshots } from '../../../src/modules/b5/snapshots'
import { env, exports } from 'cloudflare:workers'
import { evictDurableObject, runInDurableObject } from 'cloudflare:test'
import { expect, it } from 'vitest'
import type { Env } from '../../../src/env'
import { uuidv7 } from '../../../src/lib/ids'
import { matterEvents } from '../helpers/matter-events'

it.each([
  ['career', '留在研发还是转产品', '带教安排已确认'],
  ['research', '比较研究方案', '样本来源已确认'],
])('AT08 %s 重开与撤销来源后仍能读回保存时的值和引用编号', async (scenario, topic, fact) => {
  const api = 'https://prism.test/api'
  const session = await exports.default.fetch(api + '/session', { method: 'POST', body: '{}' })
  const cookie = session.headers.get('set-cookie')!.split(';')[0]
  const { data: visitor } = await session.json() as { data: { userId: string } }
  const start = await exports.default.fetch(api + '/commands', { method: 'POST', headers: { cookie },
    body: JSON.stringify({ requestId: uuidv7(), command: { type: 'start', scenario, topic } }) })
  const { data } = await start.json() as { data: { created: string } }
  const matterId = data.created, stub = (env as unknown as Env).MATTERS.getByName(matterId)
  const pin = uuidv7(), ref = uuidv7(), version = uuidv7(), condition = uuidv7(), route = uuidv7()
  const frozen = { conditions: [{ id: condition, label: fact, values: ['成立','不成立'], verified: 0 }],
    values: { [condition]: 0 }, results: [{ route: { id: route, text: topic }, lines: [{ id: 'reason', text: fact }] }] }
  await runInDurableObject(stub, (_, ctx) => {
    const sql = ctx.storage.sql, now = Date.now()
    sql.exec(`INSERT INTO history_reference(reference_id,matter_id,judgment_id,version_id,authorization_id,label,
      scope_json,status,referenced_at) VALUES(?,?,?,?,?,'历史判断',?,'active',?)`,
      ref, matterId, uuidv7(), version, uuidv7(), JSON.stringify({ reasons: [{ id: 'r1', text: fact }], conditions: [] }), now)
    sql.exec(`INSERT INTO scenario_snapshot(snapshot_id,matter_id,kind,name,snapshot_schema_version,snapshot_json,
      explanation_status,explanation_json,created_at,updated_at) VALUES(?,?,'saved','当时的选择',1,?,'ready',?,?,?)`,
      pin, matterId, JSON.stringify(frozen), JSON.stringify({ text: '当时的解释' }), now, now)
    sql.exec('INSERT INTO snapshot_reference VALUES(?,?)', pin, ref)
  })
  const read = async () => {
    for await (const f of matterEvents(cookie, matterId)) if (f.type === 'snapshot') return f.matter
    throw Error('缺少事项快照')
  }
  const before = await read()
  expect(before.pins).toMatchObject([{ ...frozen, id: pin, name: '当时的选择', explanation: '当时的解释', refs: [ref] }])
  expect(before.references).toMatchObject([{ id: ref, version, reasons: [{ id: 'r1', text: fact }], conditions: [] }])
  expect(pinStatus(before, before.pins[0])).toBe('')
  const links = () => runInDurableObject(stub, (_, ctx) => readFrozenSnapshots(ctx.storage.sql, matterId, pin)[0].references)
  expect(await links()).toEqual([{ id: ref, versionId: version, status: 'active' }])
  if (scenario === 'career') {
    // An older deployment finished version-targeted jobs locally before notifying the matter.
    const owner = (env as unknown as Env).VISITORS.getByName(visitor.userId)
    await runInDurableObject(owner, (_, ctx) => {
      const now = Date.now()
      ctx.storage.kv.delete('versionRevocationsRequeued')
      ctx.storage.sql.exec(`INSERT INTO cross_store_job(job_id,kind,target_scope_id,payload_json,status,
        attempt_count,next_attempt_at,created_at,updated_at) VALUES(?,'revoke_reference',?,?,'done',0,?,?,?)`,
        uuidv7(), visitor.userId, JSON.stringify({ matterId, versionId: version }), now, now, now)
    })
    await evictDurableObject(owner)
  } else {
    const revoked = await stub.fetch(new Request('https://matter/revoke-reference', {
      method: 'POST', body: JSON.stringify({ referenceId: ref }),
    }))
    expect(revoked.status).toBe(200)
  }
  const after = await read()
  expect(after.pins).toEqual(before.pins)
  expect(after.references).toEqual([])
  expect(pinStatus(after, after.pins[0])).toBe('引用已撤销')
  expect(await links()).toEqual([{ id: ref, versionId: version, status: 'revoked' }])
  await runInDurableObject(stub, (_, ctx) => {
    const reset = ctx.storage.sql.exec("SELECT seq,payload_json FROM event_log WHERE event_type='snapshot' ORDER BY seq DESC LIMIT 1").one()
    expect(JSON.parse(String(reset.payload_json)).matter.seq).toBe(reset.seq)
    expect(readFrozenSnapshots(ctx.storage.sql, uuidv7(), pin)).toEqual([])
    expect(readFrozenSnapshots(ctx.storage.sql, matterId, uuidv7())).toEqual([])
    expect(ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM gen_task WHERE call_kind='A5'").one().count).toBe(0)
  })
})
