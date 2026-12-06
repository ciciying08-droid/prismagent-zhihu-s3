import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { build } from 'vite'

test('a generated condition with no template can be corrected from either board entry; lab uses its own row', {timeout:30_000}, async t => {
  const fixture = '/fact-editor-fixture.jsx'
  const bundle = await build({
    root: fileURLToPath(new URL('../../', import.meta.url)), configFile:false, logLevel:'error',
    define:{'process.env.NODE_ENV':'"production"'},
    plugins:[{name:'fact-editor-fixture', resolveId(id) { if (id === fixture) return id },
      load(id) { if (id === fixture) return `
        import React from 'react'
        import {createRoot} from 'react-dom/client'
        import {SessionContext} from '/src/ui/context.ts'
        import {Bubble} from '/src/features/Actions.tsx'
        import {FactEditor, NodeTable} from '/src/features/Board.tsx'
        import {createRemoteClient} from '/src/api/remote.ts'
        const api = createRemoteClient()
        const root = createRoot(document.body.appendChild(document.createElement('main')))
        const {scenarios} = await api.read()
        const stream = api.watch('m', undefined, new AbortController().signal)
        const m = (await stream.next()).value.matter
        const run = (cmd, revision) => api.execute(cmd, m.id, revision)
        function render(editor) {
          root.render(<SessionContext.Provider value={{m, view:{scenarios}, run}}>{editor}</SessionContext.Provider>)
        }
        render(<NodeTable n={m.clues[0]} layer={4}/>)
        window.showAssistant = () => render(<Bubble close={() => {}}/>)
        window.updateBoard = async () => {
          Object.assign(m, (await stream.next()).value.set)
          Object.assign(m, (await stream.next()).value.set)
          // The live projection still wins if a guide later has an entry with the same ID.
          scenarios.research.conditions.push({...scenarios.research.conditions[0], id:m.clues[0].condition})
          await stream.return()
          render(<NodeTable n={m.clues[0]} layer={4}/>)
        }
        window.showCustomClue = () => render(<NodeTable n={m.clues[1]} layer={2}/>)
        window.showLab = () => render(<FactEditor id="lab-only" place="lab"/>)
      ` }}],
    build:{write:false, minify:false, target:'esnext', rolldownOptions:{input:fixture}},
  })
  const code = bundle.output.find(item => item.type === 'chunk' && item.isEntry).code
  const mac = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE || (existsSync(mac) ? mac : undefined)})
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(3000)
  const writes = []
  const c = {id:'access', label:'已有招募渠道', verified:null, values:['有','无']}
  const node = {id:'node', revision:98, condition:'free-form-id', conditionRevision:7, conditionLabel:'访谈时段',
    conditionOptions:['课前访谈','课后访谈'], materials:[], links:[], text:'核实访谈时段',
    picked:false, quote:'用户原话', kind:'可能原因', depth:'中层', status:'候选'}
  const matter = {id:'m', seq:1, topicRevision:1, topic:'选题', scenario:'research', modelMode:'replay', updated:0, draft:true,
    known:{}, profiles:[], dialogue:[], messages:[], allowance:0, loss:'', clues:[node], cursor:0,
    generating:false, status:'', routes:[], conditions:[], facts:{}, labReady:false, values:{}, metrics:{},
    reasons:[], pins:[], corrections:[], audit:[], references:[], returnFromLab:false, boardCarry:[]}
  const frames = [{type:'snapshot',seq:1,matter},
    {type:'patch',seq:2,set:{facts:{'lab-only':{...c,id:'lab-only',label:'旧条件名',values:['旧 A','旧 B'],verified:0,revision:11}}}},
    {type:'patch',seq:3,set:{corrections:[{id:'lost',condition:node.condition,value:-1,previous:null,previousValue:0,undone:false},
      {id:'custom-edit',condition:'custom-clue',value:-1,previous:null,previousValue:null,undone:false}],clues:[{...node,conditionLabel:'调整后的访谈时段',conditionRevision:8},
      {id:'custom-clue',revision:1,text:'导师时间',kind:'可能原因',depth:'中层',status:'已改',links:[],materials:[],quote:'导师时间',picked:true}],conditions:[{...c, revision:8},{...c,id:'custom-clue',revision:3},{...c, id:'lab-only', label:'新条件名', verified:1, revision:12}]}}]

  await page.route('http://127.0.0.1:17392/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/') return route.fulfill({contentType:'text/html',body:'<body><script type="module" src="/fixture.js"></script>'})
    if (path === '/fixture.js') return route.fulfill({contentType:'text/javascript',body:code})
    if (path === '/api/matters/m/events') return route.fulfill({contentType:'text/event-stream',
      body:frames.map(e => 'id: ' + e.seq + '\nevent: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join('')})
    if (path === '/api/matters/m/commands') writes.push(route.request().postDataJSON())
    const data = path === '/api/workspace' ? {state:{}, scenarios:{research:{conditions:[c]}}} : {}
    return route.fulfill({json:{ok:true,data}})
  })
  await page.goto('http://127.0.0.1:17392/')
  const click = async name => Promise.all([page.waitForResponse('**/matters/m/commands',{timeout:3000}),
    page.getByRole('button',{name,exact:true}).click()])
  const editor = page.locator('.fact-editor')
  for (const [value, option] of node.conditionOptions.entries()) {
    if (value === 1) {
      await page.reload()
      await page.locator('.fact-editor').waitFor()
      await page.evaluate(() => window.showAssistant())
      assert.equal(await page.getByRole('combobox').inputValue(), node.condition)
      assert.equal(await page.locator('option:checked').textContent(), node.conditionLabel)
    }
    if (value === 0) await page.locator('table').waitFor()
    assert.equal(await editor.getByRole('button').count(),2,'two options for the generated condition')
    assert.equal(await editor.locator('strong').textContent(), node.conditionLabel)
    assert.deepEqual(await editor.getByRole('button').allTextContents(), ['确认：课前访谈','确认：课后访谈'])
    await click('确认：' + option)
    assert.deepEqual(writes[value].command, {type:'correct', condition:'free-form-id', value})
    assert.equal(writes[value].expectedRevision, 7)
  }
  await page.evaluate(() => window.updateBoard())
  await editor.getByText('调整后的访谈时段').waitFor()
  await click('撤销事实更正')
  assert.deepEqual(writes[2].command, {type:'undo', id:'lost'})
  assert.equal(writes[2].expectedRevision, 8)
  await page.evaluate(() => window.showLab())
  await editor.getByText('新条件名', {exact:true}).waitFor()
  assert.deepEqual(await editor.getByRole('button').allTextContents(), ['确认：有','确认：无'])
  assert.equal(await editor.getByRole('button',{name:'确认：无'}).isDisabled(),true)
  await click('确认：有')
  assert.deepEqual(writes[3].command, {type:'correct', condition:'lab-only', value:0})
  assert.equal(writes[3].expectedRevision, 12)
  await page.evaluate(() => window.showCustomClue())
  await click('撤销事实更正')
  assert.deepEqual(writes[4].command,{type:'undo',id:'custom-edit'})
  assert.equal(writes[4].expectedRevision,3)
})
