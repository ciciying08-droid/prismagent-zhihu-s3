import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import test from 'node:test'
import {build} from 'vite'
import {chromium} from 'playwright-core'

// Build once before the browser test starts its interaction timeout.
const bundle = await build({root:fileURLToPath(new URL('../../',import.meta.url)),configFile:false,logLevel:'silent',
  define:{'process.env.NODE_ENV':'"production"'},build:{write:false,minify:false,target:'esnext',
    rolldownOptions:{input:fileURLToPath(new URL('./claim-app.fixture.jsx',import.meta.url))}}})
const code = bundle.output.find(item => item.type === 'chunk' && item.isEntry).code

test('claim editors pin the opening revision through patches and require confirmation after a fresh snapshot', {timeout:30_000}, async t => {
  const mac = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE || (existsSync(mac) ? mac : undefined)})
  t.after(() => browser.close())
  for (const screen of ['chat','board/1']) {
    const page = await browser.newPage()
    page.setDefaultTimeout(3000)
    const writes = []
    const origin = 'http://127.0.0.1:17393'
    await page.route(origin+'/**', route => {
      const path = new URL(route.request().url()).pathname
      if (path === '/') return route.fulfill({contentType:'text/html',body:'<body><script type="module" src="/fixture.js"></script>'})
      if (path === '/fixture.js') return route.fulfill({contentType:'text/javascript',body:code})
      if (path === '/api/matters/m/commands') {
        writes.push(route.request().postDataJSON())
        if (writes.length === 1) return route.fulfill({status:409,
          json:{ok:false,error:{code:'REVISION_CONFLICT',message:'主张已更新',details:{currentRevision:10}}}})
      }
      return route.fulfill({json:{ok:true,data:{}}})
    })
    await page.goto(origin+'/#/m/m/'+screen)
    const chat = screen === 'chat'
    if (chat) await page.getByRole('button',{name:'查看全部'}).click()
    await page.getByRole('button',{name:chat?'改写原始主张':'修改主张'}).click()
    const field = chat ? page.getByLabel('当前主张',{exact:true}) : page.locator('.v2d-claim textarea')
    assert.equal(await field.inputValue(),'打开时的主张')
    await field.fill('我的改写')
    await page.getByRole('radio',{name:'只是换个说法'}).check()
    await page.evaluate(() => window.patchClaim())
    await page.getByText(chat?'已收到新补丁':'编辑期间的主张',{exact:true}).last().waitFor()
    await page.getByRole('button',{name:chat?'确认改写主张':'保存主张'}).click()
    const confirm = page.getByRole('button',{name:'确认覆盖并保存'})
    await confirm.or(page.getByText('缺少所编辑对象的修订号，请刷新后重试。',{exact:true})).waitFor()
    assert.equal(writes.length,1,screen+' first write')
    assert.equal(writes[0].expectedRevision,7,screen)
    assert.deepEqual(writes[0].command,{type: 'editClaim', changeType: 'wording', text:'我的改写'})
    assert.equal(await field.inputValue(),'我的改写')
    assert.match(await page.getByText(/主张已更新为/).textContent(), /刷新后的主张/)
    assert.deepEqual(await page.evaluate(() => window.subscriptions), Array(2).fill(['/api/matters/m/events',null]))
    await confirm.click()
    await field.waitFor({state:'detached'})
    assert.equal(writes.length,2)
    assert.equal(writes[1].expectedRevision,12)
    assert.deepEqual(writes[1].command,writes[0].command)
    assert.ok(writes[0].requestId && writes[1].requestId)
    assert.notEqual(writes[1].requestId,writes[0].requestId)
    await page.close()
  }
})
