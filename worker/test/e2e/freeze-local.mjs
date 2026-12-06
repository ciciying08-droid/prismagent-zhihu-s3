// Run the complete freeze suite against the preview bundles, using only loopback and fake upstreams.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deployment } from '../../../scripts/deploy/publish.mjs'
import { withTempDir } from '../../../scripts/deploy/paths.mjs'

await withTempDir(tmpdir(), 'prism-t13-', async scratch => {
  await deployment({ scratch, environment: 'preview', publish: false })
  const { startLocalPreview } = await import('./local-preview.mjs')
  let outbound = 0
  const runtime = startLocalPreview('fake', () => {
    outbound++
    return new Response(null, { status: 403 })
  }, { workerDir: join(scratch, 'worker'), modeProbe: true })
  try {
    const target = await runtime.ready
    const child = spawn(process.execPath, ['worker/test/e2e/run.mjs'], { stdio: 'inherit', env: {
      PATH: process.env.PATH, HOME: process.env.HOME, CHROMIUM_EXECUTABLE: process.env.CHROMIUM_EXECUTABLE,
      PRISM_E2E_TIMEOUT: process.env.PRISM_E2E_TIMEOUT, PRISM_E2E_EVIDENCE: process.env.PRISM_E2E_EVIDENCE,
      PRISM_E2E_BACKEND: '1', PRISM_E2E_URL: target.href, PRISM_E2E_VIEWPORT: '1280,375',
    } })
    process.exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', code => resolve(code ?? 1))
    })
  } finally {
    await runtime.dispose()
    console.log('T13 本地 Worker 尝试外发请求数', outbound)
    assert.equal(outbound, 0)
  }
})
