import { fileURLToPath, URL } from 'node:url'
import { availableParallelism } from 'node:os'
import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

const root = new URL('.', import.meta.url)

export default defineConfig({
  root: fileURLToPath(root),
  plugins: [cloudflareTest({
    wrangler: { configPath: fileURLToPath(new URL('wrangler.jsonc', root)) },
    miniflare: { bindings: { MODEL_MODE: 'fake', ZHIHU_MODE: 'fake', LOCAL_RECOVERY: '1', PREVIEW_TEST_INVITES: '1', SESSION_HMAC_KEY: 'test-session-key', ADMIN_TOKEN: 'test-admin-token' } },
  })],
  test: {
    // Each file starts a separate workerd. Bound concurrent cold starts on developer machines.
    maxWorkers: Math.min(2, availableParallelism()),
    include: ['vitest.do.test.ts', 'test/do/**/*.{test,spec}.ts'],
  },
})
