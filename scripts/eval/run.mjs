import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const vitest = fileURLToPath(new URL('../../node_modules/vitest/vitest.mjs', import.meta.url))
if (process.env.MODEL_MODE !== 'fake' || process.env.ZHIHU_MODE !== 'fake') {
  throw Error('eval requires fake upstreams')
}
for (const [config, suite] of [
  ['worker/vitest.unit.config.ts', ['test/unit/model/replay.test.ts', 'test/unit/model/transport.test.ts']],
  ['worker/vitest.do.config.ts', ['test/do/model/pipeline.test.ts', 'test/do/model/six-calls.test.ts',
    'test/do/model/fixed-replay.test.ts', 'test/do/model/interrupted-completion.test.ts', 'test/do/model/start-a1.test.ts', 'test/do/model/retry.test.ts',
    'test/do/lab/scenario.test.ts', 'test/do/lab/lab-commands.test.ts', 'test/do/lab/scenario-explanation.test.ts', 'test/do/lab/legacy-scenario.test.ts',
    'test/do/dialogue/context-return.test.ts', 'test/do/dialogue/fact-classification.test.ts',
    'test/do/model/board-recovery.test.ts', 'test/do/model/blind-review.test.ts', 'test/do/model/comparison-authorization.test.ts',
    'test/do/history/comparison.test.ts']],
]) {
  const result = spawnSync(process.execPath, [vitest, 'run', '--config', config, ...suite], { cwd: root, stdio: 'inherit' })
  if (result.status !== 0) process.exit(result.status ?? 1)
}
