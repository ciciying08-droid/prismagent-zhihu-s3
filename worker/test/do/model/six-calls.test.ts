import { env } from 'cloudflare:workers'
import { expect, it } from 'vitest'
import { validateToolOutput, TOOL_KINDS } from '@prism/shared'
import { uuidv7 } from '../../../src/lib/ids'
import type { RunSpec } from '../../../src/ai/attempt'
import { registerComparison } from './comparison-fixture'
import type { PiRunDO } from '../../../src/do/pi-run'

const runs = (env as unknown as { PI_RUNS: DurableObjectNamespace<PiRunDO> }).PI_RUNS
for (const format of ['tool','json'] as const) {
  it.each(TOOL_KINDS)('AT03 ' + format + ' 分片经正式 Pi 与结构、业务校验：%s', async kind => {
    const runId = uuidv7()
    const spec: RunSpec = { runId, kind, format, instructions: '执行本轮验证。', promptVersion: kind + '.v1',
      manifest: { messages: ['msg'], nodes: ['claim'], materials: ['src'], references: [], profiles: [] },
      state: { scenario: 'research' }, task: '比较方案',
      ids: { candidates: ['candidate'], diffs: ['diff'] }, blocks: [
        { tag: 'user_said', id: 'msg', text: '我希望弄清科研方案所需的时间' },
        { tag: 'material', id: 'src', text: '预计招募需要两周' },
      ] }
    if (kind === 'A6') spec.comparison = (await registerComparison(spec)).grant
    const run = runs.getByName(runId)
    expect((await run.start(spec)).accepted).toBe(true)
    const stream = await new Response(await run.stream(0)).text()
    const result = await run.result()
    expect(result).toMatchObject({ status: 'done', reserved: true })
    if (result.status !== 'done') throw Error('missing_submission')
    expect(validateToolOutput(kind, result.output).ok).toBe(true)
    if (kind === 'A1' || kind === 'A5') expect(stream).toContain('string_delta')
    else if (kind === 'A3') expect(stream).toContain('element')
    else expect(stream).toBe('')
    await run.purge()
  })
}
