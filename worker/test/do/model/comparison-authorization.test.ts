import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { expect, it, vi } from 'vitest'
import { uuidv7 } from '../../../src/lib/ids'
import type { Env } from '../../../src/env'
import type { PiRunDO } from '../../../src/do/pi-run'
import type { RunSpec } from '../../../src/ai/attempt'
import { fakeCompletion } from '../../../src/ai/fake'
import { registerComparison } from './comparison-fixture'

vi.mock('../../../src/ai/fake', { spy: true })
const bindings = env as unknown as Env
const runs = bindings.PI_RUNS as DurableObjectNamespace<PiRunDO>

it.each(['职业方向','升学科研'])('AT03 %s A6 仅发送本次已授权内容，失效或错配时零发送', async topic => {
  const spec: RunSpec = { runId: uuidv7(), kind: 'A6', instructions: '解释变化。', promptVersion: 'A6.v1',
    state: { topic }, manifest: { messages: [], materials: [], nodes: [], profiles: [], references: [] },
    blocks: [], task: '复核差异', ids: { diffs: ['reason-1'] } }
  for (const change of ['absent','consumed','revoked','target','scope','content','owner','authorized'] as const) {
    const current = { ...spec, runId: uuidv7() }
    const { visitor, grant, authorization, task } = await registerComparison(current)
    if (change === 'revoked' || change === 'consumed') await runInDurableObject(visitor, (_, ctx) =>
      ctx.storage.sql.exec('UPDATE authorization_record SET status=? WHERE authorization_id=?', change, authorization).toArray())
    if (change === 'target') grant.targetId = uuidv7()
    if (change === 'scope') grant.scope.reasons = false
    if (change === 'owner') grant.userId = uuidv7()
    if (change === 'content') current.state = { topic: '不在这次授权里的文字' }
    const run = runs.getByName(current.runId)
    const input = change === 'absent' ? current : { ...current, comparison: grant }
    vi.mocked(fakeCompletion).mockClear()
    await run.start(input)
    await new Response(await run.stream(0)).text()
    if (change === 'authorized') {
      expect(await run.result()).toMatchObject({ status: 'done' })
      expect((await run.start(input)).accepted).toBe(false)
      expect(fakeCompletion).toHaveBeenCalledTimes(1)
      // Reopen a new attempt on the same durable task after the owner consumes the one-off grant.
      const retryId = uuidv7()
      await runInDurableObject(visitor, (_, ctx) => {
        const sql = ctx.storage.sql
        sql.exec("UPDATE authorization_record SET status='consumed' WHERE authorization_id=?", authorization)
        sql.exec("UPDATE gen_run SET status='completed' WHERE run_id=?", current.runId)
        sql.exec('UPDATE gen_task SET attempt_count=2 WHERE task_id=?', task)
        sql.exec(`INSERT INTO gen_run(run_id,task_id,attempt,model_name,prompt_version,schema_version,status,started_at)
          VALUES(?,?,2,'deepseek-flash','A6.v1','1','running',?)`,retryId,task,Date.now())
      })
      const retry = runs.getByName(retryId)
      await retry.start({ ...input, runId: retryId })
      await new Response(await retry.stream(0)).text()
      expect(await retry.result()).toMatchObject({ status: 'failed', retryable: false, reserved: false })
      expect(fakeCompletion).toHaveBeenCalledTimes(1)
      await retry.purge()
    } else {
      expect(await run.result(), change).toMatchObject({ status: 'failed', retryable: false })
      expect(fakeCompletion).toHaveBeenCalledTimes(0)
    }
    await run.purge()
  }
}, 20_000)
