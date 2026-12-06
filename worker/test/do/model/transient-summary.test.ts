import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { expect, it } from 'vitest'
import { validateToolOutput } from '@prism/shared'
import { uuidv7 } from '../../../src/lib/ids'
import type { RunSpec } from '../../../src/ai/attempt'
import type { PiRunDO } from '../../../src/do/pi-run'

const runs = (env as unknown as { PI_RUNS: DurableObjectNamespace<PiRunDO> }).PI_RUNS
const SUMMARY = '知乎摘要：同类研究的受试者招募周期通常为两到三周'

// Regression: summaries ran Pi on a MemoryStorage that PiHarness never saw, so every A2/A3 settled `not_found`.
it.each(['A2', 'A3'] as const)('知乎摘要作为临时材料时 %s 经 PiRunDO 完成且摘要不落盘', async kind => {
  const runId = uuidv7()
  const spec: RunSpec = { runId, kind, format: 'tool', instructions: '执行本轮验证。', promptVersion: kind + '.v1',
    manifest: { messages: ['msg'], nodes: ['claim'], materials: ['src', 'zh'], references: [], profiles: [] },
    state: { scenario: 'research' }, task: '比较方案',
    ids: { candidates: ['candidate'], diffs: ['diff'] }, blocks: [
      { tag: 'user_said', id: 'msg', text: '我希望弄清科研方案所需的时间' },
      { tag: 'material', id: 'src', text: '预计招募需要两周' },
      { tag: 'material', id: 'zh', text: SUMMARY, transient: true },
    ] }
  const run = runs.getByName(runId)
  expect((await run.start(spec)).accepted).toBe(true)
  const stream = await new Response(await run.stream(0)).text()
  const result = await run.result()
  expect(result).toMatchObject({ status: 'done', reserved: true })
  if (result.status !== 'done') throw Error('missing_submission')
  expect(validateToolOutput(kind, result.output).ok).toBe(true)
  if (kind === 'A3') expect(stream).toContain('element')
  await runInDurableObject(run, (_, ctx) => {
    const tables = ctx.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").toArray()
    for (const { name } of tables) {
      if (name.startsWith('_cf_') || name === 'sqlite_sequence') continue
      const rows = JSON.stringify(ctx.storage.sql.exec(`SELECT * FROM "${name}"`).toArray())
      expect(rows).not.toContain('招募周期通常为两到三周')
    }
    expect(JSON.stringify([...ctx.storage.kv.list()])).not.toContain('招募周期通常为两到三周')
  })
  await run.purge()
})
