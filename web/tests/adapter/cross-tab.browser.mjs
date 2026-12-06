// Run with Node 24 and the same Chrome executable used for test:acceptance.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import test from 'node:test'
import { chromium } from 'playwright-core'

test('delayed command cannot read back across a cookie replacement in another tab', { timeout:30_000 }, async t => {
  const bundle = await build({
    root: fileURLToPath(new URL('../../', import.meta.url)),
    configFile: false,
    logLevel: 'silent',
    build: {
      write: false,
      target: 'esnext',
      lib: {
        entry: fileURLToPath(new URL('../../src/api/remote.ts', import.meta.url)),
        formats: ['es'],
        fileName: 'remote',
      },
    },
  })
  const [output] = Array.isArray(bundle) ? bundle : [bundle]
  const entry = output.output.find(item => item.type === 'chunk' && item.isEntry)
  assert.ok(entry?.exports.includes('createRemoteClient'))
  const source = entry.code
  const mac = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  const executablePath = process.env.CHROMIUM_EXECUTABLE || (existsSync(mac) ? mac : undefined)
  const browser = await chromium.launch({ executablePath, headless:true })
  t.after(() => browser.close())
  for (const method of ['execute','send']) {
    await t.test(method, async subtest => {
      const context = await browser.newContext()
      subtest.after(() => context.close())
      const origin = 'http://127.0.0.1:17391'
      let serial = 0
      const viewers = []
      const sent = Promise.withResolvers(), release = Promise.withResolvers()
      await context.route(origin + '/**', async route => {
        const request = route.request()
        const path = new URL(request.url()).pathname
        const cookie = (await request.headerValue('cookie')) ?? ''
        const viewer = /prism_session=(\d+)/.exec(cookie)?.[1]
        const ok = (data, headers) => route.fulfill({ json:{ok:true,data,traceId:'browser'}, headers })
        if (path === '/remote.js') return route.fulfill({ contentType:'text/javascript', body:source })
        if (path === '/api/session') {
          const id = viewer ?? String(++serial)
          return ok({}, { 'set-cookie': 'prism_session='+id+'; Path=/api; HttpOnly; SameSite=Lax' })
        }
        if (path === '/api/commands') {
          sent.resolve(request.postDataJSON().requestId)
          await release.promise
          return ok({ created:'matter-'+viewer })
        }
        if (path === '/api/workspace') {
          viewers.push(viewer)
          return ok({ state:{ visitor:viewer } })
        }
        return route.fulfill({contentType:'text/html',body:'<title>Adapter fixture</title>'})
      })
      const [a,b] = await Promise.all([context.newPage(),context.newPage()])
      await Promise.all([a.goto(origin),b.goto(origin)])
      const result = a.evaluate(async method => {
        const { createRemoteClient } = await import('/remote.js')
        try { return await createRemoteClient()[method]({type:'start',topic:'demo',scenario:'career'}, null) }
        catch (error) { return {name:error.name, requestId:error.requestId} }
      }, method)
      let requestId
      try {
        requestId = await Promise.race([
          sent.promise,
          result.then(value => { assert.fail('First tab finished before sending the command: ' + JSON.stringify(value)) }),
        ])
        await context.clearCookies({ name:'prism_session' })
        const view = await b.evaluate(async () => (await import('/remote.js')).createRemoteClient().read())
        assert.equal(view.state.visitor,'2')
      } finally { release.resolve() }
      assert.deepEqual(await result, {name:'WriteOutcomeUnknownError',requestId})
      assert.deepEqual(viewers,['2'])
    })
  }
})
