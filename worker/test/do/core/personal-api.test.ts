import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { expect, it } from 'vitest'
import { uuidv7 } from '../../../src/lib/ids'
import { VisitorDO } from '../../../src/do/visitor'

async function call(path: string, cookie = '', data?: object) {
  return exports.default.fetch(
    new Request('https://prism.test/api/' + path, {
      method: data ? 'POST' : 'GET',
      headers: { cookie, 'content-type': 'application/json' },
      body: data && JSON.stringify(data),
    }),
  )
}
it('counts two new matters atomically and isolates personal credentials from replies and other visitors', async () => {
  const open = await call('session', '', {})
  const cookie = open.headers.get('set-cookie')!.split(';')[0]
  const identity = ((await open.json()) as any).data.userId
  const visitor = (
    (env as unknown as import('../../../src/env').Env).VISITORS as DurableObjectNamespace<VisitorDO>
  ).getByName(identity)
  await runInDurableObject(visitor, (instance) => {
    ;(instance as any).env.MODEL_CREDENTIAL_KEY = btoa('01234567890123456789012345678901')
  })
  const path = 'me/model-settings'
  const state = async () => ((await (await call(path, cookie)).json()) as any).data
  expect(await state()).toMatchObject({ remaining: 2, config: null })
  const start = (requestId = uuidv7()) =>
    call('commands', cookie, {
      requestId,
      command: { type: 'start', topic: '科研方向', scenario: 'research' },
    })
  const id = uuidv7()
  const first = await start(id)
  expect(first.status).toBe(200)
  const firstId = ((await first.json()) as any).data.created
  expect((await start(id)).status).toBe(200)
  const race = await Promise.all([start(), start()])
  expect(race.map((r) => r.status).sort()).toEqual([200, 422])
  expect((await state()).remaining).toBe(0)
  const key = 'test-example-private-value-1234'
  const save = {
    requestId: uuidv7(),
    revision: 0,
    config: { protocol: 'chat', baseUrl: 'https://api.deepseek.com/v1', model: 'example-model', key },
  }
  const res = await call(path, cookie, save)
  const response = await res.text()
  expect(res.status).toBe(200)
  expect(response).toContain('1234')
  expect(response).not.toContain(key)
  expect((await call(path, cookie, save)).status).toBe(200)
  const paid = await start()
  expect(paid.status).toBe(200)
  const paidId = ((await paid.json()) as any).data.created
  expect(await visitor.personalModelForMatter(firstId)).toEqual({ source: 'team' })
  expect(await visitor.personalModelForMatter(paidId)).toMatchObject({
    source: 'personal',
    config: { key, model: 'example-model' },
  })
  await runInDurableObject(visitor, (_, ctx) => {
    const sealed = ctx.storage.kv.get('model-access:settings') as any
    expect(sealed.secret).toBeTruthy()
    expect(JSON.stringify(sealed)).not.toContain(key)
  })
  const other = (await call('session', '', {})).headers.get('set-cookie')!.split(';')[0]
  expect(((await (await call(path, other)).json()) as any).data.config).toBeNull()
  expect(await (await call('me/export', cookie)).text()).not.toContain(key)
  expect((await call(path, cookie, { requestId: uuidv7(), revision: 1, config: null })).status).toBe(200)
  expect((await start()).status).toBe(422)
  expect(await visitor.personalModelForMatter(paidId)).toEqual({ source: 'personal', config: null })
  expect((await call(path)).status).toBe(401)
}, 20000)

it('keeps the revision of a legacy configuration and treats it as missing for new and existing matters', async () => {
  const session = await call('session', '', {})
  const cookie = session.headers.get('set-cookie')!.split(';')[0]
  const { data: { userId } } = await session.json() as { data: { userId: string } }
  const bindings = env as unknown as import('../../../src/env').Env
  const visitor = (bindings.VISITORS as DurableObjectNamespace<VisitorDO>).getByName(userId)
  const paidId = uuidv7()
  await runInDurableObject(visitor, (_, ctx) => {
    const now = Date.now()
    ctx.storage.sql.exec(`INSERT INTO matter(matter_id,user_id,title,scenario,entry,expires_at,created_at,updated_at)
      VALUES(?,?,'科研方向','research','explore',?,?,?)`, paidId, userId, now + 60_000, now, now)
    ctx.storage.kv.put('model-access:free-count', 2)
    ctx.storage.kv.put('model-access:personal:' + paidId, true)
    ctx.storage.kv.put('model-access:settings', {
      revision: 3,
      config: { protocol: 'chat', baseUrl: 'https://api.moonshot.cn/v1', model: 'legacy-name', lastFour: '1234' },
      secret: 'unused-legacy-ciphertext',
      iv: 'unused-legacy-iv',
    })
  })

  const path = 'me/model-settings'
  const res = await call(path, cookie)
  expect(await res.json()).toMatchObject({ data: { remaining: 0, revision: 3, config: null } })
  expect(await visitor.personalModelForMatter(paidId)).toEqual({ source: 'personal', config: null })
  const start = await call('commands', cookie, {
    requestId: uuidv7(),
    command: { type: 'start', topic: '科研方向', scenario: 'research' },
  })
  expect(start.status).toBe(422)

  const rejected = await call(path, cookie, {
    requestId: uuidv7(),
    revision: 3,
    config: { protocol: 'chat', baseUrl: 'https://api.moonshot.cn/v1', model: 'legacy-name', key: 'fixture-key' },
  })
  expect(rejected.status).toBe(400)
  expect(await rejected.json()).toMatchObject({
    error: { code: 'INVALID_ARGUMENT', message: '目前个人 API 仅支持 DeepSeek 官方接口（https://api.deepseek.com）。' },
  })
})
