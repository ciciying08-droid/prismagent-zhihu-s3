import { runInDurableObject } from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { expect, test } from 'vitest'

declare global {
  namespace Cloudflare {
    interface GlobalProps {
      mainModule: typeof import('./src/index')
    }
  }
}

test('AT01 instantiates SQLite Durable Objects in workerd with fake upstreams', async () => {
  const bindings = env as Record<string, unknown>
  expect(bindings.MODEL_MODE).toBe('fake')
  expect(bindings.ZHIHU_MODE).toBe('fake')

  const classes = {
    VISITORS: 'VisitorDO',
    MATTERS: 'MatterDO',
    PI_RUNS: 'PiRunDO',
    METRICS: 'MetricsDO',
  }

  for (const [binding, className] of Object.entries(classes)) {
    const namespace = bindings[binding] as DurableObjectNamespace
    expect(namespace, `${binding} must be bound`).toBeDefined()

    const stub = namespace.get(namespace.idFromName('at01'))
    await runInDurableObject(stub, (instance, state) => {
      expect(state.storage.sql.exec('SELECT 1 AS ready').one()).toEqual({ ready: 1 })
      expect(instance.constructor.name).toBe(className)
    })
  }
})

test('the Worker returns an API error envelope for an unknown route', async () => {
  const response = await exports.default.fetch('https://prism.test/api/missing-route')
  expect(response.status).toBe(404)
  expect(await response.json()).toMatchObject({
    ok: false,
    error: { code: 'NOT_FOUND' },
    traceId: expect.any(String),
  })
})
