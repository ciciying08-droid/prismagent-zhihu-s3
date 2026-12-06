import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { createHmac } from 'node:crypto'
import { expect, it } from 'vitest'
import type { VisitorDO } from '../../../src/do/visitor'
import type { Env } from '../../../src/env'
import { uuidv7 } from '../../../src/lib/ids'
import worker from '../../../src/index'

const origin = 'https://prism.test'
const admin = 'test-admin-token'
function post(path: string, data: object, cookie = '', authorization = '') {
  return exports.default.fetch(new Request(origin + '/api/' + path, {
    method: 'POST', headers: { origin, cookie, authorization, 'content-type': 'application/json' },
    body: JSON.stringify(data),
  }))
}
function ticket(expiresAt = Date.now() + 600_000) {
  const id = crypto.randomUUID()
  const payload = 'v1.' + id + '.' + expiresAt
  const signature = createHmac('sha256', admin).update('prismagent/preview-test-invite/' + origin + '/' + payload).digest('hex')
  return { id, expiresAt, token: payload + '.' + signature }
}
async function visitor() {
  const res = await post('session', {})
  const cookie = res.headers.get('set-cookie')!.split(';')[0]
  const id = (await res.json() as any).data.userId
  const stub = ((env as unknown as Env).VISITORS as DurableObjectNamespace<VisitorDO>).getByName(id)
  await runInDurableObject(stub, instance => {
    ;(instance as any).env.MODEL_CREDENTIAL_KEY = btoa('01234567890123456789012345678901')
  })
  return { cookie, stub }
}
const start = (cookie: string) => post('commands', {
  requestId: uuidv7(), command: { type: 'start', topic: '设备验收', scenario: 'career', entry: 'lab' },
}, cookie)
const redeem = (token: string, cookie: string) => post('test-invites/redeem', { token }, cookie)

it('reserves twelve independent browser sessions for one invitation and keeps ordinary quotas and revocation effective', async () => {
  const [phone, pc, other] = await Promise.all([visitor(), visitor(), visitor()])
  const invite = ticket()
  const check = await post('test-invites/check', { token: invite.token })
  expect(check.status).toBe(200)
  expect((await check.json() as any).data).toEqual({ capacity: 12, expiresAt: invite.expiresAt })
  expect((await redeem(invite.token, '')).status).toBe(401)
  const first = await Promise.all([redeem(invite.token, phone.cookie), redeem(invite.token, phone.cookie)])
  expect(first.map(r => r.status)).toEqual([200, 200])
  // Eleven distinct sessions hold places before two browsers race for the last one.
  for (let seat = 1; seat < 11; seat++) {
    expect((await redeem(invite.token, (await visitor()).cookie)).status).toBe(200)
  }
  const second = await Promise.all([redeem(invite.token, pc.cookie), redeem(invite.token, other.cookie)])
  expect(second.map(r => r.status).sort()).toEqual([200, 409])
  const [winner, ordinary] = second[0].ok ? [pc, other] : [other, pc]
  for (const v of [phone, winner, ordinary]) {
    for (let i = 0; i < 2; i++) expect((await start(v.cookie)).status).toBe(200)
  }
  const third = await start(phone.cookie)
  expect(third.status).toBe(200)
  const matter = (await third.json() as any).data.created
  expect((await start(winner.cookie)).status).toBe(200)
  expect((await start(ordinary.cookie)).status).toBe(422)
  const ws = await exports.default.fetch(new Request(origin + '/api/workspace', {headers: {cookie: winner.cookie}}))
  expect((await ws.json() as any).data.state.matters.map((m: any) => m.id)).not.toContain(matter)
  expect(await phone.stub.personalModelForMatter(matter)).toEqual({ source: 'team', testInviteId: invite.id })
  const revoke = (auth: string) => post('admin/test-invites/revoke', { id: invite.id }, '', auth)
  expect((await revoke('Bearer ' + invite.token)).status).toBe(401)
  expect((await revoke('Bearer ' + admin)).status).toBe(200)
  expect((await redeem(invite.token, phone.cookie)).status).toBe(403)
  expect((await start(phone.cookie)).status).toBe(422)
  expect(await phone.stub.personalModelForMatter(matter)).toEqual({ source: 'personal', config: null })
}, 30000)

it('rejects expired or incorrectly signed invitations before opening a session', async () => {
  const closed = await worker.fetch(new Request(origin + '/api/test-invites/check', {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ token: ticket().token }),
  }), { ...env, PREVIEW_TEST_INVITES: undefined } as unknown as Env)
  expect(closed.status).toBe(404)
  const modifiedHost = 'https://public.test'
  const wrongHost = await exports.default.fetch(new Request(modifiedHost + '/api/test-invites/check', {
    method: 'POST', headers: { origin: modifiedHost, 'content-type': 'application/json' },
    body: JSON.stringify({ token: ticket().token }),
  }))
  expect(wrongHost.status).toBe(403)
  const expired = ticket(Date.now() - 1000)
  expect((await post('test-invites/check', { token: expired.token })).status).toBe(403)
  const valid = ticket()
  const last = valid.token.endsWith('f') ? '0' : 'f'
  expect((await post('test-invites/check', { token: valid.token.slice(0, -1) + last })).status).toBe(403)
})
