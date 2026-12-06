// Exercise the preview service binding and real DO isolation. Only the platform log is simulated.
import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { afterEach, expect, test, vi } from 'vitest'
import type { MetricsDO } from '../../../src/do/metrics'
import type { Env } from '../../../src/env'
import type { MatterDO } from '../../../src/do/matter'
import type { VisitorDO } from '../../../src/do/visitor'
import { uuidv7 } from '../../../src/lib/ids'
import * as platform from '../../../src/ops/platform-bookmarks'
import * as access from '../../../src/ops/recovery-access'

vi.mock('../../../src/ops/platform-bookmarks', { spy: true })
vi.mock('../../../src/ops/recovery-access', { spy: true })
afterEach(() => vi.restoreAllMocks())

test.each(['career','research'] as const)('%s records actual per-object targets and waits for rollback before readmission', async scenario => {
  const rpc = exports.PreviewRecovery({})
  const call = (path: string, cookie?: string, command?: object, expectedRevision?: number) =>
    exports.default.fetch('https://test/api/' + path, { method: command ? 'POST' : 'GET',
      headers: { cookie: cookie ?? '' }, body: command ? JSON.stringify({ requestId: uuidv7(), command, expectedRevision }) : undefined })
  const session = await call('session', undefined, {})
  const cookie = session.headers.get('set-cookie')!.split(';')[0]
  const { data: { userId } } = await session.json() as { data: { userId: string } }
  const start = await call('commands', cookie, { type: 'start', scenario, entry: 'lab', topic: '复核当前选择' })
  const { data: { created: matterId } } = await start.json() as { data: { created: string } }

  vi.mocked(access.previewPitrEnabled).mockReturnValue(true)
  type Store = DurableObjectState['storage']
  const points = new Map<string, { kv: Map<string, unknown>; topic?: string }>()
  const topic = (store: Store) => store.sql.exec<{ topic: string }>('SELECT topic FROM matter_state').toArray()[0]?.topic
  vi.mocked(platform.currentBookmark).mockImplementation(async (store: Store) => {
    const bookmark = String(points.size + 1).padStart(8, '0')
    points.set(bookmark, { kv: new Map(store.kv.list()), topic: topic(store) })
    return bookmark
  })
  const restore = vi.mocked(platform.scheduleRestore).mockImplementation(async (ctx, bookmark) => {
    const old = points.get(bookmark)!
    ctx.storage.transactionSync(() => {
      for (const [key] of [...ctx.storage.kv.list()]) ctx.storage.kv.delete(key)
      for (const [key, value] of old.kv) ctx.storage.kv.put(key, value)
      if (old.topic !== undefined) ctx.storage.sql.exec('UPDATE matter_state SET topic=?', old.topic)
    })
  })
  const early = await rpc.markEarly(userId, matterId)
  expect(early).toBeTruthy()
  expect(await rpc.markEarly(uuidv7(), matterId)).toBeNull()
  const edited = '核对后的选择'
  expect((await call('matters/' + matterId + '/commands', cookie, { type: 'editClaim', changeType: 'wording', text: edited }, 1)).status).toBe(200)
  const save = async (stance: string) => {
    const res = await call('matters/' + matterId + '/commands', cookie, { type: 'save', judgment: {
      stance, reasons: [{ id: 'reason', text: '原因' }], conditions: [], confidence: '中', next: '确认' } })
    expect(res.status).toBe(200)
    return (await res.json() as { data: { versionId: string } }).data.versionId
  }
  const gone = await save('删除的判断')
  const kept = await save('保留的判断')
  expect((await call('commands', cookie, { type: 'deleteVersion', id: gone })).status).toBe(200)
  const bindings = env as unknown as Env
  const visitor = (bindings.VISITORS as DurableObjectNamespace<VisitorDO>).getByName(userId)
  const matter = (bindings.MATTERS as DurableObjectNamespace<MatterDO>).getByName(matterId)
  await runInDurableObject(visitor, obj => obj.alarm())
  await expect.poll(() => runInDurableObject(matter, (_, state) => state.storage.sql
    .exec("SELECT COUNT(*) AS n FROM gen_task WHERE status IN ('pending','running','uncertain')").one().n), {timeout:8000}).toBe(0)
  await runInDurableObject(matter, obj => obj.alarm())
  const metrics = (bindings.METRICS as DurableObjectNamespace<MetricsDO>).getByName('global')
  const runId = uuidv7()
  expect((await metrics.reserve({ runId, inputBytes: 100, outputTokens: 100 })).granted).toBe(true)
  const reservation = () => runInDurableObject(metrics, (_, state) => state.storage.kv.get('reserve:' + runId))
  const beforeRestore = await reservation()
  expect(beforeRestore).toMatchObject({ runId, reservedMicroCny: 1000 })
  const lock = await rpc.isolate(userId)
  expect(lock).toBeTruthy()
  await expect.poll(() => rpc.capture(userId, lock!), { timeout: 4000 }).toBe(true)
  const inventory = await rpc.manifest(userId, lock!)
  expect(inventory?.objects.map(p => p.name)).toEqual([userId, matterId])
  expect(await rpc.release(userId, lock!)).toBe(false)
  expect(await rpc.restore(userId, lock!, 'matter', uuidv7(), 'early')).toBe(false)
  expect(restore).not.toHaveBeenCalled()
  await rpc.restore(userId, lock!, 'matter', matterId, 'early')
  expect(restore.mock.calls[0][1]).toEqual(early?.bookmark)
  expect(await rpc.inspect(userId, lock!, 'matter', matterId)).toBe('early')
  expect(await runInDurableObject(matter, (_, state) => topic(state.storage))).toBe('复核当前选择')
  expect(await reservation()).toEqual(beforeRestore)
  expect((await call('workspace', cookie)).status).toBe(500)
  expect((await call('matters/' + matterId + '/events?since=0', cookie)).status).toBe(500)
  expect(await rpc.release(userId, lock!)).toBe(false)
  await rpc.restore(userId, lock!, 'matter', matterId, 'clean')
  expect(await rpc.inspect(userId, lock!, 'matter', matterId)).toBe('clean')
  expect(await rpc.restore(userId, lock!, 'matter', matterId, 'early')).toBe(false)
  expect(await rpc.release(userId, lock!)).toBe(false)
  await rpc.restore(userId, lock!, 'visitor', userId, 'clean')
  expect(await rpc.release(userId, lock!)).toBe(true)
  expect(await reservation()).toEqual(beforeRestore)
  expect(await runInDurableObject(matter, (_, state) => topic(state.storage))).toBe(edited)
  const view = await (await call('workspace', cookie)).json() as { data: { state: { versions: { id: string }[] } } }
  expect(view.data.state.versions.map(v => v.id)).toEqual([kept])
  expect(await rpc.restore(userId, lock!, 'matter', matterId, 'clean')).toBe(false)
}, 30_000)
