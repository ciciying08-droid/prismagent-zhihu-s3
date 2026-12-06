import assert from 'node:assert/strict'
import { collectCommands, confirmedCommand } from './receipts.mjs'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
const repo = resolve(import.meta.dirname, '../../..')
const { chromium } = createRequire(join(repo, 'web/package.json'))('playwright-core')
const demo = pathToFileURL(join(repo, 'web/dist/prismagent-demo.html')).href
export const target = new URL(process.env.PRISM_E2E_URL || demo).href
const url = new URL(target)
export const offline = target === demo
const local = ['localhost','127.0.0.1','[::1]'].includes(url.hostname) && ['http:','https:'].includes(url.protocol)
const preview = target === 'https://preview.prismagent.pages.dev/'
assert.ok(offline || (!url.username && !url.password && target === url.origin + '/' && (local || preview)), '目标必须是本地或固定预览首页')
const backendFlag = process.env.PRISM_E2E_BACKEND ?? '0'
assert.ok(['0','1'].includes(backendFlag), 'PRISM_E2E_BACKEND 必须为 0 或 1')
export const backend = backendFlag === '1'
assert.ok(backend || !process.env.PRISM_E2E_EVIDENCE, '取证文件需要 PRISM_E2E_BACKEND=1')
export const timeout = Number(process.env.PRISM_E2E_TIMEOUT || 8000)
assert.ok(Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 120000, '需要有限的超时')
export async function request(path, init = {}) {
  const response = await fetch(new URL(path,target), { ...init, redirect:'error', signal:AbortSignal.timeout(timeout) })
  return { response, text:await response.text() }
}
async function verifyTarget() {
  if (offline) { assert.ok(!backend, '冻结运行需要已核验的 HTTP 假上游目标'); return }
  if (local) {
    // Test harness diagnostics only. A nonce distinguishes a running harness from static config or an SPA fallback.
    const nonce = crypto.randomUUID()
    const { response, text } = await request('/.well-known/prism-e2e?nonce=' + nonce)
    const modes = JSON.parse(text)
    assert.ok(response.ok && modes.nonce === nonce && modes.MODEL_MODE === 'fake' && modes.ZHIHU_MODE === 'fake', '本地运行目标未确认双 fake')
    return
  }
  const token = process.env.CLOUDFLARE_API_TOKEN
  assert.ok(token, '核验当前预览版本需要只读 Cloudflare 身份')
  const api = async path => {
    const r = await fetch('https://api.cloudflare.com/client/v4/accounts/2aa8dbc029d14d59387849eab32f3628/' + path,
      { headers:{authorization:'Bearer ' + token}, redirect:'error', signal:AbortSignal.timeout(timeout) })
    const body = await r.json()
    assert.ok(r.ok && body.success, '读取当前预览绑定失败')
    return body.result
  }
  const pages = await api('pages/projects/prismagent')
  const service = pages.deployment_configs.preview.services.API_WORKER
  assert.ok(pages.production_branch === 'main' && service.service === 'prismagent-api-preview' && !service.environment)
  const script = 'workers/scripts/prismagent-api-preview/'
  const active = (await api(script + 'deployments')).deployments[0].versions
  assert.ok(active.length > 0)
  for (const { version_id } of active) {
    const { resources } = await api(script + 'versions/' + version_id)
    for (const name of ['MODEL_MODE','ZHIHU_MODE']) assert.ok(resources.bindings.some(b => b.name === name && b.type === 'plain_text' && b.text === 'fake'))
  }
}
await verifyTarget()
export const observations = process.env.PRISM_E2E_EVIDENCE ? JSON.parse(readFileSync(process.env.PRISM_E2E_EVIDENCE,'utf8')) : {}
export const viewports = (process.env.PRISM_E2E_VIEWPORT || (backend ? '1280,375' : '1280')).split(',').map((w) => {
  const width = Number(w)
  assert.ok(width === 1280 || width === 375, 'PRISM_E2E_VIEWPORT 只支持 1280、375')
  return { width, height: width === 375 ? 812 : 880 }
})
const mac = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const executablePath = process.env.CHROMIUM_EXECUTABLE || (existsSync(mac) ? mac : undefined)
export const scenarios = [
  {
    id: 'career',
    label: '职业方向选择 · 年轻职场人',
    routes: ['争取内部转到产品岗', '留在运营岗，先做产品协作项目'],
    conditions: ['带教安排', '跨岗实践'],
    positive: '已安排带教',
    negative: '尚无带教安排',
    weeks: [
      [{ 带教能持续: '4' }, /带教 4 周，上手约 8 周，缺口 4 周/],
      [{ 带教能持续: '8' }, /带教 8 周，能覆盖约 8 周的上手期/],
      [{ 带教能持续: '' }, /还没填，无法判断/],
    ],
    blindNote: '带教人可能在我转岗前就换组',
  },
  {
    id: 'research',
    label: '升学与科研方案选择',
    routes: ['做问卷，直接收集同学的回答', '用公开数据回答已有问题'],
    conditions: ['样本渠道', '数据字段'],
    positive: '已有招募渠道',
    negative: '尚无招募渠道',
    weeks: [
      [{ 采集数据: '3', 分析: '3', 写作: '2' }, /合计 8 周，在 8 周期限内/],
      [{ 写作: '3' }, /合计 9 周，超出 8 周期限 1 周/],
      [{ 写作: '' }, null], // 清空一项后不再给出合计；“未知”文案待 T11 定稿
    ],
    blindNote: '招募延迟会压缩分析时间',
  },
]
export async function openBrowser(viewport) {
  const browser = await chromium.launch({ executablePath, timeout, args: preview ? [] : ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ' + url.hostname] })
  const context = await browser.newContext({ viewport, offline, serviceWorkers: 'block', deviceScaleFactor: 1, reducedMotion: 'reduce' })
  await context.routeWebSocket(/.*/, socket => socket.close())
  const page = await context.newPage()
  const cdp = await context.newCDPSession(page)
  await cdp.send('Fetch.enable', { patterns:[{urlPattern:'http*',requestStage:'Request'}] })
  cdp.on('Fetch.requestPaused', ({requestId,request}) => {
    const allowed = !offline && new URL(request.url).origin === url.origin
    void cdp.send(allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest', allowed ? {requestId} : {requestId,errorReason:'BlockedByClient'}).catch(()=>{})
  })
  const errors = []
  const { add, commands } = collectCommands(timeout)
  page.on('request', req => {
    const dest = new URL(req.url())
    if (req.method() === 'POST' && dest.origin === url.origin && /^\/api\/(?:matters\/[^/]+\/)?commands$/.test(dest.pathname)) {
      add(confirmedCommand(req))
    }
  })
  page.on('pageerror', (e) => errors.push(e.message))
  page.setDefaultTimeout(timeout)
  return { browser, page, errors, commands, close: () => browser.close() }
}
export function ui(page) {
  const btn = (name, scope = page) => scope.getByRole('button', { name, exact: true })
  const u = {
    btn,
    click: (name, scope = page) => btn(name, scope).first().click(),
    heading: (name) => page.getByRole('heading', { name, exact: true }).first().waitFor(),
    dialog: (name) => page.getByRole('dialog', { name }),
    text: (re) => page.getByText(re).first().waitFor(),
    async home() {
      await page.goto(target)
      await page.locator('.greet').waitFor()
    },
    async start(scenario, lab) {
      await u.click(scenario.label)
      const topic = (await page.getByLabel('此刻的问题').inputValue()).trim()
      assert.ok(topic)
      await u.click(lab ? '认知岔路：我已有几个选项，直接比较' : '认知勘探：先聊聊我的情况')
      return topic
    },
    async configure(scenario) {
      if (backend) {
        const ledger = page.getByRole('region',{name:'路线台账'})
        await ledger.waitFor()
        for (const name of scenario.routes) {
          const route = ledger.locator('strong').filter({hasText:name}).locator('..')
          const add = route.getByRole('button',{name:'加入',exact:true})
          if (await add.count()) {
            await add.click()
            await add.waitFor({state:'hidden'})
          }
        }
      } else {
        await page.getByText('1–8 个两值条件').first().waitFor()
        const choices = page.locator('.config .choices').first()
        for (const name of scenario.routes) await u.click('＋ ' + name, choices)
      }
      for (const c of scenario.conditions) {
        if (backend) await page.getByRole('checkbox',{name:new RegExp(c)}).check()
        else await u.click('＋ ' + c)
      }
      await u.click('开始比较')
      if (backend) {
        await page.getByRole('button',{name:'试算这条路的时间安排'}).click()
        await page.locator('.lab-week-inputs').waitFor()
      } else await u.heading('认知岔路实验室')
    },
    async fillWeeks(values) {
      const more = page.getByRole('button', { name: /^更多变量/ })
      if (await more.count()) await more.first().click()
      const edits = []
      for (const [label, value] of Object.entries(values)) {
        const box = page.getByLabel(label + ' 数值', { exact: true })
        const id = await box.evaluate(el => el.closest('[data-variable-id]')?.dataset.variableId)
        assert.ok(id, '周数控件缺少变量 ID')
        edits.push({ id, value: value === '' ? null : Number(value) })
        const confirmed = backend && page.waitForResponse(res => {
          if (res.request().method() !== 'POST' || !res.url().endsWith('/commands')) return false
          const cmd = res.request().postDataJSON().command
          return cmd.type === 'labValue' && cmd.id === id && cmd.value === edits.at(-1).value && res.ok()
        })
        await box.fill(value)
        await box.blur()
        if (confirmed) await confirmed
      }
      return edits
    },
    async answerFirst(matterId) {
      const before = await page.locator('.thread .msg.user').count()
      if (backend) {
        const group = page.getByRole('group',{name:'可选回答'})
        const option=group.locator('.answer-row').first()
        await option.waitFor()
        const text=await option.locator('span').innerText()
        const question=await page.locator('.answer-prompt').innerText()
        const current=(await matterSnapshot(page,matterId)).messages.findLast(row=>row.kind==='question'&&row.done)
        assert.ok(current?.text===question)
        await option.click()
        await page.getByRole('button', { name: /^(提交|发送)$/ }).click()
        await page.waitForFunction(n=>document.querySelectorAll('.thread .msg.user').length>n,before)
        return {question,text,slot:current.slot,skip:false}
      }
      await page.locator('.pills .pill').first().waitFor()
      const question = await page.locator('.thread .msg.ai.live .ai-text').innerText()
      const multi = (await page.locator('.pills-note').count()) > 0
      const first = page.locator('.pills .pill').first()
      const text = (await first.innerText()).trim()
      let slot
      if (backend) {
        const snapshot = await matterSnapshot(page, matterId)
        const current = snapshot.messages.findLast(row => !row.via &&
          (row.role === 'user' || ['question','limit','complete'].includes(row.kind)))
        assert.ok(current?.kind === 'question' && current.done && current.text === question)
        slot = current.slot
      }
      await first.click()
      if (multi) await u.click('发送')
      await page.waitForFunction((n) => document.querySelectorAll('.thread .msg.user').length > n, before)
      return { question, text, slot, skip:false }
    },
  }
  return u
}

export async function workspace(page) {
  return page.evaluate(async ms => {
    const res = await fetch('/api/workspace', { cache:'no-store', redirect:'error', signal:AbortSignal.timeout(ms) })
    if (!res.ok) throw Error('读取工作区失败 ' + res.status)
    const body = await res.json()
    if (body.ok !== true || !body.data?.state) throw Error('工作区缺少状态')
    return body.data
  }, timeout)
}

// 04 §3.1: a new subscription without a cursor starts with the latest snapshot.
export async function matterSnapshot(page, id) {
  const snapshot = await page.evaluate(({ id, ms }) => new Promise((resolve, reject) => {
    const source = new EventSource('/api/matters/' + encodeURIComponent(id) + '/events')
    const stop = () => { clearTimeout(timer); source.close() }
    const timer = setTimeout(() => { stop(); reject(Error('事项快照超时')) }, ms)
    source.onerror = () => { stop(); reject(Error('读取事项快照失败')) }
    source.addEventListener('snapshot', event => {
      stop()
      try { resolve(JSON.parse(event.data)) } catch (error) { reject(error) }
    })
  }), { id, ms:timeout })
  assert.equal(snapshot.type, 'snapshot')
  assert.equal(snapshot.matter?.id, id)
  return snapshot.matter
}

// Capture the candidates for this start before any setup command can change the matter.
export async function readLabSelection(page, matterId, scenario) {
  const { labCandidates, routeLedger } = await matterSnapshot(page, matterId)
  function selected(labels, rows, key) {
    return labels.map(label => {
      const matches = rows.filter(row => row[key] === label)
      assert.equal(matches.length, 1, '事项须有唯一匹配候选：' + label)
      assert.ok(matches[0].id)
      return matches[0]
    })
  }
  assert.ok(labCandidates, '事项快照缺少直达候选')
  const routes=routeLedger.filter(row=>row.status!=='withdrawn').map(({id,label})=>({id,text:label}))
  const conditions=labCandidates.filter(row=>row.kind==='condition').map(row=>({id:row.id,label:row.text,values:[row.valueA,row.valueB],verified:null}))
  return { routes:selected(scenario.routes, routes, 'text'), conditions:selected(scenario.conditions, conditions, 'label') }
}
