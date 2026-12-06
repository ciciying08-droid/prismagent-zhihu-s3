import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { expect } from 'vitest'
import type { Scenario } from '@prism/shared/domain/types'
import type { Env } from '../../../src/env'
import { uuidv7 } from '../../../src/lib/ids'
import { matterEvents } from '../helpers/matter-events'

export const scenes = [
  { scenario: 'career', topic: '比较产品和运营方向', route: '产品方向', label: '带教安排', said: '目前还没有带教安排' },
  { scenario: 'research', topic: '比较问卷和公开数据研究', route: '问卷研究', label: '样本渠道', said: '目前还没有样本渠道' },
] as const

export async function openMatter(scene: { scenario: Scenario; topic: string }, cookie?: string, entry?: 'lab') {
  const api = 'https://prism.test/api'
  if (!cookie) {
    const session = await exports.default.fetch(api + '/session', { method: 'POST', body: '{}' })
    cookie = session.headers.get('set-cookie')!.split(';')[0]
  }
  const send = (path: string, command: object, requestId = uuidv7(), expectedRevision?: number) =>
    exports.default.fetch(api + path, { method: 'POST', headers: { cookie: cookie! },
      body: JSON.stringify({ requestId, command, expectedRevision }) })
  const start = await send('/commands', { type: 'start', topic: scene.topic, scenario: scene.scenario, entry })
  expect(start.status).toBe(200)
  const { data: { created: id, taskId } } = await start.json() as { data: { created: string; taskId: string } }
  const stub = (env as unknown as Env).MATTERS.getByName(id)
  const wait = async (task: string) => {
    await expect.poll(() => runInDurableObject(stub, (_, ctx) => ctx.storage.sql.exec(
      `SELECT status FROM gen_task WHERE task_id=? AND status IN ('completed','failed','cancelled')
       AND NOT EXISTS(SELECT 1 FROM gen_run WHERE task_id=? AND runtime_purged_at IS NULL)`, task, task).toArray().length),
    { timeout: 8000 }).toBe(1)
  }
  await wait(taskId)
  const post = (command: object, requestId?: string, revision?: number) => send('/matters/' + id + '/commands', command, requestId, revision)
  const snapshot = async (since?: number) => {
    for await (const frame of matterEvents(cookie!, id, since)) {
      if (frame.type === 'snapshot') return frame.matter
      throw Error('expected snapshot')
    }
    throw Error('empty stream')
  }
  return { cookie, id, stub, post, wait, snapshot }
}

export async function accepted(response: Response) {
  expect(response.status, response.ok ? undefined : await response.clone().text()).toBe(200)
  return await response.json() as { ok: true; data: { seq: number; taskId: string }; traceId: string }
}
