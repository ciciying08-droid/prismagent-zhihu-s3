// Run after npm run build: node tests/ink-redesign.mjs
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'

const mac = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const executablePath = process.env.CHROMIUM_EXECUTABLE || (existsSync(mac) ? mac : undefined)
const directory = await mkdtemp(join(tmpdir(), 'prism-offline-'))
const copy = join(directory, 'prismagent-demo.html')
const origin = pathToFileURL(copy).href
const viewport = { width: 1672, height: 941 }
let browser

try {
  await copyFile(new URL('../dist/prismagent-demo.html', import.meta.url), copy)
  browser = await chromium.launch({ executablePath })
  const page = await browser.newPage({ viewport })
  await page.context().setOffline(true)
  const errors = []
  const assetRequests = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('requestfailed', (r) => errors.push(r.url() + ' ' + r.failure()?.errorText))
  page.on('request', (r) => {
    const url = r.url()
    if (url !== origin && !url.startsWith('data:') && !url.startsWith('blob:')) assetRequests.push(url)
  })
  page.setDefaultTimeout(8000)
  const click = (name) => page.getByRole('button', { name, exact: true }).first().click()
  const research = () => click('升学与科研方案选择')
  const home = async () => {
    await click('PrismAgent 首屏')
    await page.locator('.greet').waitFor()
  }
  const resize = async (size) => {
    await page.waitForFunction(() => !document.documentElement.matches(':active-view-transition'))
    await page.setViewportSize(size)
    await page.waitForFunction(({ width, height }) => {
      if (innerWidth !== width || innerHeight !== height) return false
      const root = document.documentElement
      const narrow = root.clientWidth < 900
      const scale = narrow ? root.clientWidth / 1672 : Math.max(root.clientWidth / 1672, innerHeight / 941)
      return root.dataset.plate === (narrow ? 'narrow' : 'wide') &&
        root.style.getPropertyValue('--plate-k') === scale.toFixed(5)
    }, size)
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  }
  const sizes = [{ width: 1280, height: 880 }, { width: 1024, height: 1366 },
    { width: 375, height: 812 }, { width: 320, height: 640 }]
  const capture = async (name, size) => {
    if (!process.env.PRISM_LAYOUT_SHOTS) return
    await mkdir(process.env.PRISM_LAYOUT_SHOTS, { recursive: true })
    await page.screenshot({path: join(process.env.PRISM_LAYOUT_SHOTS, name + '-' + size.width + 'x' + size.height + '.png'), animations: 'disabled'})
  }
  const assertCenters = async (buttons) => {
    for (const button of await buttons.all()) {
      const reachable = await button.evaluate(el => {
        const r = el.getBoundingClientRect()
        const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
        return el.contains(hit) || (el.matches('.river-node[aria-pressed="true"]') && Boolean(hit?.closest('.river-knob')))
      })
      assert.ok(reachable, 'visible hit target at ' + JSON.stringify(page.viewportSize()) + ': ' + await button.getAttribute('aria-label'))
    }
  }
  const assertTabFocus = async (control) => {
    await control.focus()
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Tab')
    // Back-Tab from the first control can leave the document. Tab into it again.
    if (await page.evaluate(() => document.activeElement === document.body)) await page.keyboard.press('Tab')
    const focus = await control.evaluate(el => ({
      expected: el.getAttribute('aria-label') ?? el.textContent,
      active: document.activeElement.getAttribute('aria-label') ?? document.activeElement.textContent.slice(0, 80),
      visible: el === document.activeElement && el.matches(':focus-visible'),
      outline: getComputedStyle(el).outlineStyle,
    }))
    assert.ok(focus.visible, 'Tab should focus ' + focus.expected + ', reached ' + focus.active)
    assert.notEqual(focus.outline, 'none', focus.expected + ' should have a focus outline')
  }
  const assertButtonFocus = async (scope) => {
    const buttons = await scope.getByRole('button').all()
    for (const button of buttons) {
      if (await button.isVisible() && await button.isEnabled()) await assertTabFocus(button)
    }
  }
  const generateBoard = async () => {
    const generate = page.getByRole('button', { name: '生成认知剖面', exact: true })
    for (let i = 0; i < 8 && !(await generate.count()); i++) {
      const count = await page.locator('.thread .msg.user').count()
      const choice = page.locator('.pills .pill').first()
      await choice.click()
      if (await page.locator('.pills-note').count()) await click('发送')
      await page.waitForFunction((n) => document.querySelectorAll('.thread .msg.user').length > n, count)
    }
    await generate.click()
    await page.getByText(/勘探完成|没找到目标团队的可核对材料/).first().waitFor({ timeout: 16000 })
  }
  const cdp = await page.context().newCDPSession(page)
  const center = ({ x, y, width, height }) => ({ x: x + width / 2, y: y + height / 2 })
  const imagesLoaded = () => page.evaluate(async () => {
    const images = Array.from(document.images)
    await Promise.all(images.map((img) => img.decode()))
    return images.every((img) => img.naturalWidth > 0)
  })
  await page.goto(origin)
  await page.locator('.greet').waitFor()
  await page.locator('.plate-img').waitFor()
  assert.ok(await imagesLoaded(), 'home images should decode')
  const embedded = await page.evaluate(async () => {
    const webp = /data:image\/webp;base64,[\w+/=]+/g
    const imagesIn = (selector) => Array.from(document.querySelectorAll(selector), (element) => element.textContent)
      .join('').match(webp) ?? []
    const css = new Set(imagesIn('style'))
    const urls = new Set([...css, ...imagesIn('script')])
    const background = getComputedStyle(document.documentElement).backgroundImage
    if (![...css].some((url) => background.includes(url))) throw Error('The page background must use an embedded image')
    await Promise.all([...urls].map(async (src) => {
      const image = new Image()
      image.src = src
      await image.decode()
      if (!image.naturalWidth) throw Error('Invalid embedded WebP')
    }))
    return { css: css.size, total: urls.size }
  })
  assert.ok(embedded.css >= 7, 'all seven CSS WebP backgrounds should be embedded and decodable')
  assert.ok(embedded.total >= 15, 'all fifteen WebP assets should be embedded and decodable')
  console.log('PASS offline home and ' + embedded.total + ' embedded WebPs (' + (await stat(copy)).size + ' bytes)')

  await research()
  await assertButtonFocus(page.locator('.pdf-home'))
  await click('认知岔路：我已有几个选项，直接比较')
  const addRoute = page.locator('.config .choices').first().getByRole('button', { name: /^＋ / }).first()
  await addRoute.click()
  await addRoute.click()
  await click('＋ 样本渠道')
  await click('＋ 数据字段')
  await click('开始比较')
  const road = page.locator('.pdf-road')
  const roadSigns = road.locator('.pdf-road-sign')
  const roadNodes = road.locator('.pdf-road-node')
  await roadNodes.first().waitFor()
  const labUrl = page.url()
  await assertButtonFocus(road)
  console.log('PASS Tab shows focus on the two-route sign and checkpoint')

  const readCamera = () => road.evaluate(el => [el.style.getPropertyValue('--cam-x'), el.style.getPropertyValue('--cam-y')])
  const roadBox = await road.boundingBox()
  const startPan = { x: roadBox.x + roadBox.width / 2, y: roadBox.y + roadBox.height * .88 }
  const controlsBox = await page.locator('.lab-reading-choices').boundingBox()
  const outsideRoad = { x: controlsBox.x + controlsBox.width / 2, y: controlsBox.y + 35 }
  await page.waitForFunction(({ startPan, outsideRoad }) =>
    document.elementFromPoint(startPan.x, startPan.y)?.closest('.pdf-road') &&
    document.elementFromPoint(outsideRoad.x, outsideRoad.y)?.closest('.lab-reading-choices') &&
    !document.elementFromPoint(outsideRoad.x, outsideRoad.y)?.closest('.pdf-road'), { startPan, outsideRoad })
  await page.mouse.move(startPan.x, startPan.y)
  await page.mouse.wheel(0, -110)
  await page.getByRole('button', { name: '复位画面', exact: true }).waitFor()
  const cameraBefore = await readCamera()
  await page.mouse.down()
  await page.mouse.move(outsideRoad.x, outsideRoad.y)
  await page.mouse.up()
  await page.mouse.move(startPan.x - 35, startPan.y - 20)
  assert.deepEqual(await readCamera(), cameraBefore, 'movement without a pressed button must not pan after outside release')
  assert.equal(await road.evaluate(el => el.classList.contains('is-panning')), false)

  for (const event of ['pointercancel', 'lostpointercapture', 'pointermove']) {
    await page.evaluate(() => {
      window.addEventListener('pointerdown', (e) => { window.testPointerId = e.pointerId }, { once: true })
    })
    await page.mouse.move(startPan.x, startPan.y)
    await page.mouse.down()
    await page.mouse.move(startPan.x - 45, startPan.y - 30)
    await page.locator('.pdf-road.is-panning').waitFor()
    const pointerId = await page.evaluate(() => window.testPointerId)
    await road.dispatchEvent(event, { pointerId, buttons: 0 })
    assert.equal(await road.evaluate(el => el.classList.contains('is-panning')), false, event + ' must end panning')
    await page.mouse.up()
  }
  await click('复位画面')
  await page.locator('.pdf-road.is-easing').waitFor({ state: 'hidden' })
  const rightSign = roadSigns.nth(1)
  const rightRoute = await rightSign.getAttribute('data-route')
  const rightNode = road.locator(`.pdf-road-node[data-route="${rightRoute}"]`).first()
  await page.mouse.move(startPan.x, startPan.y)
  await page.mouse.wheel(0, -110)
  await page.getByRole('button', { name: '复位画面', exact: true }).waitFor()
  assert.equal(await rightSign.getAttribute('aria-pressed'), 'false')
  await rightSign.click()
  assert.equal(await rightSign.getAttribute('aria-pressed'), 'true')
  await rightNode.click()
  assert.equal(await rightNode.getAttribute('aria-pressed'), 'true')
  await page.getByRole('dialog', { name: '路径依据' }).waitFor()
  await page.keyboard.press('Escape')
  console.log('PASS outside release and interrupted panning, plus ordinary clicks at zoom')

  assert.equal(await road.evaluate(el => getComputedStyle(el).touchAction), 'none')
  const touchStart = center(await rightNode.boundingBox())
  await page.waitForFunction(({ x, y }) =>
    Boolean(document.elementFromPoint(x, y)?.closest('.pdf-road-node')), touchStart)
  const touch = (type, point) => cdp.send('Input.dispatchTouchEvent', {
    type, touchPoints: point ? [point] : [],
  })
  const touchTarget = async (control) => {
    const { x, y, misses } = await control.evaluate(async el => {
      const afterPaint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      await afterPaint()
      let rect = el.getBoundingClientRect()
      const initialY = rect.top + rect.height / 2
      if (initialY < 16 || initialY > innerHeight - 16) {
        el.scrollIntoView({ block: 'center', behavior: 'instant' })
        await afterPaint()
        rect = el.getBoundingClientRect()
      }
      const x = rect.left + rect.width / 2
      const y = rect.top + rect.height / 2
      const offsets = [-15.75, 15.75]
      const misses = offsets.flatMap(dx => offsets.flatMap(dy => {
        const hit = document.elementFromPoint(x + dx, y + dy)
        return el.contains(hit) ? [] : [{ dx, dy, hit: hit?.className ?? null }]
      }))
      return { x, y, misses }
    })
    assert.deepEqual(misses, [], '32px touch target at ' + x + ',' + y + ': ' + await control.getAttribute('aria-label'))
    return { x, y }
  }
  const tapOffset = async (control, dx, dy = 0) => {
    const { x, y } = await touchTarget(control)
    await touch('touchStart', { x: x + dx, y: y + dy })
    await touch('touchEnd')
  }
  const readPanX = async () => Number.parseFloat((await readCamera())[0])
  let previousX = await readPanX()
  await touch('touchStart', touchStart)
  for (const shift of [30, 65, 100]) {
    await touch('touchMove', { x: touchStart.x - shift, y: touchStart.y - shift / 2 })
    await page.waitForFunction((x) => {
      const canvas = document.querySelector('.pdf-road.is-panning')
      return canvas && Number.parseFloat(canvas.style.getPropertyValue('--cam-x')) < x - 5
    }, previousX)
    previousX = await readPanX()
  }
  await touch('touchEnd')
  await page.locator('.pdf-road.is-panning').waitFor({ state: 'detached' })
  assert.equal(await readPanX(), previousX)
  await click('复位画面')
  assert.equal(await road.evaluate(el => getComputedStyle(el).touchAction), 'pan-y')
  console.log('PASS native touch panning from a checkpoint continues through capture transfer and ends on release')

  await resize({ width: 375, height: 812 })
  const mobileRoad = page.locator('.v2-road-scene:not(.pdf-road)')
  await mobileRoad.waitFor()
  const roadTargetSelector = 'button:is(.v2-road-sign, .v2-road-node)'
  const roadTargets = mobileRoad.locator(roadTargetSelector)
  assert.equal(await roadTargets.count(), 8)
  for (const [index, target] of (await roadTargets.all()).entries()) {
    await tapOffset(target, index % 2 ? 8 : -8)
    if (await target.getAttribute('data-point')) await page.keyboard.press('Escape')
    assert.equal(await target.getAttribute('aria-pressed'), 'true')
    assert.equal(await mobileRoad.locator(roadTargetSelector + '[aria-pressed="true"]').count(), 1)
  }
  for (const size of sizes) {
    await resize(size)
    if (size.width >= 900) {
      await roadNodes.first().waitFor()
      await assertCenters(road.locator(roadTargetSelector))
    }
    await capture('two-roads', size)
  }
  console.log('PASS all six checkpoints and both signs are separately touchable at 375px')
  await resize(viewport)

  await home()
  await research()
  await click('认知岔路：我已有几个选项，直接比较')
  const routes = page.locator('.config .choices').first().getByRole('button', { name: /^＋ / })
  await routes.first().click()
  await routes.first().click()
  await click('加一条路')
  await page.getByLabel('路 3', { exact: true }).fill('先做小样本预研')
  await click('＋ 样本渠道')
  await click('＋ 数据字段')
  await click('开始比较')
  const signs = page.locator('.v2-road-sign')
  await signs.nth(2).click()
  assert.equal(await signs.count(), 3)
  assert.equal(await signs.nth(2).getAttribute('aria-pressed'), 'true')
  const checkpoint = page.getByRole('button', { name: /^路线 C 先做小样本预研 · / }).first()
  await checkpoint.click()
  assert.equal(await checkpoint.getAttribute('aria-pressed'), 'true')
  assert.match(await page.locator('dialog[open] .v2-lab-checkpoint').innerText(), /条件/)
  await page.keyboard.press('Escape')
  const curves = mobileRoad.locator('.v2-road-path path')
  const paths = () => curves.evaluateAll(nodes => nodes.map(node => node.getAttribute('d')))
  const assertDisjoint = async (width) => {
    const overlaps = await roadTargets.evaluateAll(buttons => {
      const boxes = buttons.map(button => button.getBoundingClientRect())
      const pairs = []
      for (const [i,a] of boxes.entries()) for (let j=i+1; j<boxes.length; j++) {
        const b = boxes[j]
        if (Math.min(a.right,b.right) > Math.max(a.left,b.left) &&
            Math.min(a.bottom,b.bottom) > Math.max(a.top,b.top))
          pairs.push([buttons[i].getAttribute('aria-label'), buttons[j].getAttribute('aria-label')])
      }
      return pairs
    })
    assert.deepEqual(overlaps, [], 'overlapping three-road controls at ' + width)
  }
  const desktopPaths = await paths()
  assert.ok(desktopPaths.length > 0)
  for (const size of sizes) {
    await resize(size)
    await capture('three-roads', size)
    if ([320,375,1280].includes(size.width)) {
      await page.emulateMedia({reducedMotion:'reduce'})
      await mobileRoad.scrollIntoViewIfNeeded()
      const controls = await roadTargets.all()
      assert.equal(controls.length,12)
      for (const selected of controls) {
        await selected.evaluate(el => el.click())
        if (await selected.getAttribute('data-point')) await page.keyboard.press('Escape')
        assert.equal(await selected.getAttribute('aria-pressed'),'true')
        await page.mouse.move(0,0)
        await assertDisjoint(size.width)
        for (const hovered of controls) {
          await hovered.hover()
          // A narrow viewport can scroll on pointer entry. Reposition at the settled target.
          if (!await hovered.evaluate(el => el.matches(':hover'))) await hovered.hover()
          assert.ok(await hovered.evaluate(el => el.matches(':hover')))
          await assertDisjoint(size.width)
        }
      }
      console.log('PASS 12 selected states and 144 selected/hovered combinations, all 66 target pairs disjoint at ' + size.width)
      await page.emulateMedia({reducedMotion:'no-preference'})
    }
    if (size.width <= 375) {
      assert.deepEqual(await paths(), desktopPaths, 'frozen road geometry')
      const scene = await mobileRoad.boundingBox()
      const height = size.width === 375 ? 309 : 259.453125
      assert.ok(Math.abs(scene.height - height) < 0.1, 'frozen three-road canvas at ' + size.width)
      assert.equal(await roadTargets.count(), 12)
      for (const control of await roadTargets.all()) {
        await control.scrollIntoViewIfNeeded()
        const reachable = await control.evaluate(el => {
          const box = el.getBoundingClientRect()
          const cx = box.x + box.width / 2, cy = box.y + box.height / 2
          const hits = (x, y) => el.contains(document.elementFromPoint(x, y))
          if (![-15.75,15.75].every(dx => [-15.75,15.75].every(dy => hits(cx+dx,cy+dy)))) return false
          const marker = el.nextElementSibling
          if (!marker?.matches('.v2-road-marker')) return true
          const r = marker.getBoundingClientRect()
          return hits(r.x+r.width/2, r.y+r.height/2)
        })
        assert.ok(reachable, '32px hit area and visible center at ' + size.width + ': ' + await control.getAttribute('aria-label'))
        await tapOffset(control, 8)
        if (await control.getAttribute('data-point')) await page.keyboard.press('Escape')
        assert.equal(await control.getAttribute('aria-pressed'), 'true')
      }
    }
  }
  console.log('PASS three-route sign and checkpoint')

  await home()
  await resize({ width: 375, height: 812 })
  for (const name of ['个人中心', '认知时间机器']) {
    const control = page.getByRole('button', { name, exact: true })
    assert.ok(await control.evaluate(el => Array.from(el.children).some(child => {
      const { width, height } = child.getBoundingClientRect()
      return width > 0 && height > 0 && child.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    })), name + ' should show an icon or label at 375px')
    await control.click()
    if (name === '个人中心') {
      await page.locator('.v2-profile-center').waitFor()
      await click('自定义 API')
      await page.getByText('目前仅支持 DeepSeek 官方 API。', { exact: true }).waitFor()
      await page.getByLabel('API Key', { exact: true }).fill('example-visual-test-key')
      await click('保存配置')
      await page.getByText('已配置个人 API', { exact: true }).waitFor()
      await home()
    } else {
      const history = page.getByRole('dialog', { name })
      await history.getByRole('button', { name: '关闭', exact: true }).click()
      await history.waitFor({ state: 'hidden' })
    }
  }
  console.log('PASS visible and usable profile and history navigation at 375px')
  await research()
  await click('认知勘探：先聊聊我的情况')
  await click('查看全部')
  const checklist = page.getByRole('dialog', { name: '了解清单' })
  await checklist.waitFor()
  await checklist.getByRole('button', { name: '关闭', exact: true }).click()
  await checklist.waitFor({ state: 'hidden' })
  console.log('PASS opens and closes the checklist at 375px')
  const chatUrl = page.url()
  await resize({ width: 1280, height: 880 })
  await page.locator('.pdf-chat .pill').first().waitFor()
  await assertButtonFocus(page.locator('.pdf-chat'))
  await generateBoard()
  const progress = page.getByRole('progressbar', { name: '已探索地层' })
  const assertProgress = async (value) => {
    assert.equal(await progress.getAttribute('aria-valuenow'), value)
    assert.equal(await progress.getAttribute('aria-valuemax'), '5')
    assert.equal(await progress.evaluate(el => getComputedStyle(el).clip), 'rect(0px, 0px, 0px, 0px)')
  }
  await assertProgress('0')
  assert.ok(await imagesLoaded(), 'strata images should decode')
  await page.locator('.pdf-strata-tags').getByRole('button', { name: /^查看候选变量/ }).click()
  await page.waitForURL(/\/board\/5$/)
  assert.ok(await imagesLoaded(), 'layer detail images should decode')
  await assertProgress('1')
  await assertButtonFocus(page.locator('.v2d-page'))
  console.log('PASS board and layer progress bars are visually hidden and exposed by role')
  await click('返回地层')
  console.log('PASS board footer lets the candidate-variable tag receive clicks at 1280×880')

  const rig = page.locator('.pdf-strata-rig')
  await rig.waitFor()
  await resize(viewport)
  const boardUrl = page.url()
  await page.evaluate(() => window.scrollTo(0, 0))
  const exploration = () => page.evaluate(() => {
    const matterId = location.hash.split('/')[2]
    const state = JSON.parse(localStorage.getItem('prismagent.demo.v2'))
    return state.matters.find(matter => matter.id === matterId).geoV2
  })
  const progressBefore = await exploration()
  assert.ok(!progressBefore?.explored.includes(0), 'the uppermost layer must still be unvisited')
  await page.waitForFunction(() => document.elementFromPoint(400, 240)?.closest('.pdf-strata-rig'))
  await page.mouse.click(400, 240)
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.equal(page.url(), boardUrl, 'clicking a transparent pixel must leave the board open')
  assert.deepEqual(await exploration(), progressBefore, 'clicking a transparent pixel must not visit a layer')
  console.log('PASS a blank strata click leaves the route and exploration progress unchanged')

  await page.waitForFunction(() => document.elementFromPoint(820, 560)?.closest('.pdf-strata-rig'))
  await page.mouse.move(820, 560)
  await page.mouse.down()
  await page.mouse.move(1020, 690, { steps: 15 })
  await page.mouse.up()
  await assertTabFocus(page.getByRole('button', { name: '恢复默认视角', exact: true }))
  await page.evaluate(() => scrollTo(0, 0))
  assert.match(page.url(), /\/board$/)
  assert.equal(await rig.evaluate((el) => getComputedStyle(el).getPropertyValue('--ry')), '22deg')
  const anchor = page.locator('.pdf-slab[data-layer="3"] .pdf-slab-anchor')
  const rotated = await anchor.boundingBox()
  const point = { x: rotated.x + 40, y: rotated.y - 28 }
  const canvas = await page.locator('.pdf-strata .plate-canvas').boundingBox()
  const originalX = (point.x - canvas.x) * 1672 / canvas.width
  const originalY = (point.y - canvas.y) * 941 / canvas.height
  const originalBorder = 694 + (622 - 694) * (originalX - 800) / (1260 - 800)
  assert.ok(originalY < originalBorder - 6, 'this point would select the shallower layer before rotation')
  await page.mouse.click(point.x, point.y)
  await page.waitForURL(/\/board\/4$/)
  await click('返回地层')
  console.log('PASS rotating leaves the board open and a click selects the projected layer')

  const leaderAligned = ({ initialY, readY } = {}) => {
    const anchor = document.querySelector('.pdf-slab[data-layer="3"] .pdf-slab-anchor').getBoundingClientRect()
    const dot = document.querySelectorAll('.pdf-strata-leaders circle')[3].getBoundingClientRect()
    const y = anchor.top + anchor.height / 2
    if (readY) return y
    const distance = Math.hypot(anchor.x + anchor.width / 2 - dot.x - dot.width / 2, y - dot.y - dot.height / 2)
    return distance < 1 && (initialY == null || initialY - y > 5)
  }
  await rig.waitFor()
  await page.mouse.move(2, 2)
  await page.evaluate(() => scrollTo(0, 0))
  const initialY = await page.evaluate(leaderAligned, { readY: true })
  await page.locator('.pdf-strata-tag button').nth(3).hover()
  await page.waitForFunction(leaderAligned, { initialY })
  await page.mouse.move(2, 2)
  const strataCanvas = page.locator('.pdf-strata .plate-canvas')
  await strataCanvas.evaluate(el => { el.hidden = true })
  await resize({ width: 1440, height: 900 })
  assert.ok(await page.locator('.pdf-strata-leaders circle').evaluateAll(dots => dots.every(dot =>
    ['cx', 'cy'].every(axis => Number.isFinite(Number(dot.getAttribute(axis)))))),
  'hidden canvas resize must keep the last finite anchor coordinates')
  await rig.evaluate(el => el.style.setProperty('--ry', '12deg'))
  await strataCanvas.evaluate(el => { el.hidden = false })
  await page.waitForFunction(leaderAligned)
  await resize(viewport)
  await assertButtonFocus(page.locator('.pdf-strata-tags'))
  await assertTabFocus(page.getByRole('button', { name: '开始勘探', exact: true }))
  console.log('PASS strata leaders stay finite when hidden, remeasure on reveal and follow a hovered slab')

  const tags = page.locator('.pdf-strata-tag button.v2-terrain-label')
  const counts = page.locator('.v2-layer-list .v2-layer-count')
  const readCounts = async () => {
    assert.equal(await counts.count(), 5)
    const visible = await counts.allInnerTexts()
    assert.ok(visible.every(count => /^\d+$/.test(count)))
    for (const count of await counts.all()) assert.ok(await count.isVisible())
    const tagCounts = await tags.evaluateAll(buttons => buttons.map(button =>
      button.getAttribute('aria-label').match(/，(\d+) 条线索，/)[1]))
    assert.deepEqual(visible, tagCounts)
    return visible
  }
  const allCounts = await readCounts()
  await click('盲点')
  const blindCounts = await readCounts()
  assert.notDeepEqual(blindCounts, allCounts)
  await click('有材料')
  assert.notDeepEqual(await readCounts(), blindCounts)
  await click('全部')
  assert.deepEqual(await readCounts(), allCounts)
  console.log('PASS all five visible counts follow the active strata filter')

  await page.emulateMedia({ reducedMotion: 'reduce' })
  await resize({ width: 375, height: 640 })
  const startExploration = page.getByRole('button', { name: '开始勘探', exact: true })
  await startExploration.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
  assert.ok(await tags.first().evaluate(el => el.getBoundingClientRect().bottom < 0),
    'the first layer must start above the viewport')
  await startExploration.click()
  const digControl = page.getByRole('button', { name: '挖掘原始主张', exact: true })
  await page.waitForFunction(() => {
    const button = document.querySelector('.pdf-strata-dig')
    if (!button || document.activeElement !== button) return false
    const { top, bottom, left, right } = button.getBoundingClientRect()
    return top >= 0 && bottom <= innerHeight && left >= 0 && right <= document.documentElement.clientWidth
  })
  assert.ok(await digControl.evaluate(el => document.activeElement === el))
  console.log('PASS starting exploration moves focus to the visible dig control at 375×640')

  await resize({ width: 375, height: 812 })
  for (const [index, tag] of (await tags.all()).entries()) {
    await tapOffset(tag, index % 2 ? 8 : -8)
    await page.waitForURL(boardUrl + '/' + (index + 1))
    await click('返回地层')
    await page.waitForURL(boardUrl)
  }
  console.log('PASS all five strata labels are separately touchable at 375px')

  for (const [width, height] of [[1280, 720], [1280, 1024], [1440, 900], [1920, 1080], [1920, 1200]]) {
    await resize({ width, height })
    await page.evaluate(() => window.scrollTo(0, 0))
    await page.locator('.v2-conversation textarea').click()
    assert.ok(await page.locator('.v2-conversation textarea').evaluate(el => document.activeElement === el))
    await click('有材料')
    assert.equal(await page.getByRole('button', { name: '有材料', exact: true }).getAttribute('aria-pressed'), 'true')
    for (const [index, tag] of (await tags.all()).entries()) {
      const point = center(await tag.boundingBox())
      assert.ok(await tag.evaluate((el, { x, y }) => el.contains(document.elementFromPoint(x, y)), point),
        width + '×' + height + ': center must hit layer ' + (index + 1))
      await page.mouse.click(point.x, point.y)
      await page.waitForURL(boardUrl + '/' + (index + 1))
      await click('返回地层')
      await page.waitForURL(boardUrl)
    }
    await click('全部')
    console.log('PASS all five tag centers and both panels are clickable at ' + width + '×' + height)
  }
  await resize(viewport)
  await page.emulateMedia({ reducedMotion: 'no-preference' })

  await click('形成我的判断')
  const form = page.locator('dialog[open]')
  const fields = form.locator('input:not([type]), input[type=text]')
  for (const field of await fields.all()) {
    if (!(await field.inputValue())) {
      await field.fill('先核对字段说明')
      break
    }
  }
  await click('存入时间机器')
  await page.getByRole('dialog', { name: '认知时间机器' }).getByRole('button', { name: '关闭', exact: true }).click()
  await home()
  await click('认知时间机器')
  const voyage = page.frameLocator('.river-voyage-frame')
  await voyage.locator('#following').click()
  await voyage.locator('#counter b').getByText('02', { exact: true }).waitFor()
  const mark = voyage.locator('#mooring')
  const judgment = await mark.locator('strong').innerText()
  await mark.click()
  const reading = page.getByRole('dialog', { name: '已保存的判断', exact: true })
  assert.equal(await reading.locator('.version-detail h3').innerText(), judgment)
  await page.keyboard.press('Escape')
  await reading.waitFor({ state: 'hidden' })
  await page.waitForFunction(() =>
    document.querySelector('.river-voyage-frame')?.contentDocument?.activeElement?.id === 'mooring',
  )
  await page.keyboard.press('Enter')
  await reading.waitFor()
  await reading.getByRole('button', { name: '关闭', exact: true }).click()
  console.log('PASS downstream station opens its saved judgment and restores keyboard focus')
  await click('时间轴')
  await page.locator('.river-node').nth(2).waitFor()
  assert.ok(await imagesLoaded(), 'river image should decode')
  const nodes = page.locator('.river-node')
  const first = nodes.first()
  for (const size of sizes) {
    await resize(size)
    if (size.width >= 900) await assertCenters(nodes)
    await capture('river', size)
  }
  await resize(viewport)
  await assertButtonFocus(page.locator('.river'))
  await assertTabFocus(page.getByRole('slider', { name: '时间游标' }))
  await first.click()
  const source = await page.locator('.river-when').innerText()
  assert.match(source, /^V1 ·/)
  await page.locator('.river-compare').click()
  assert.ok(await page.locator('.river-compare-title').evaluate(el => document.activeElement === el))
  await assertButtonFocus(page.locator('.river-compare-page'))
  console.log('PASS Tab shows focus indicators on home, chat, strata, river and comparison controls')
  const target = page.locator('.compare label select')
  const initialTag = await page.locator('.river-compare-page .river-node.is-on .river-tag').innerText()
  assert.doesNotMatch(initialTag, /V2$/)
  await target.selectOption('sample-v2')
  const labels = await page.locator('.river-compare-page .river-tag').allTextContents()
  assert.match(labels[0], /V1$/)
  assert.match(labels[1], /V2$/)
  assert.match(await page.locator('.compare-stance p').nth(1).innerText(), /先检查字段说明，再决定分析范围/)
  assert.ok(await imagesLoaded(), 'comparison image should decode')
  await click('← 返回时间轴')
  assert.ok(await page.locator('.river-compare').evaluate(el => document.activeElement === el))
  assert.equal(await page.locator('.river-when').innerText(), source)
  assert.equal(await first.getAttribute('aria-pressed'), 'true')
  assert.equal(await page.getByRole('slider', { name: '时间游标' }).getAttribute('aria-valuenow'), '1')
  console.log('PASS comparison target, label, body, restored source selection and keyboard focus')

  const river = page.locator('.river')
  const knob = page.getByRole('slider', { name: '时间游标' })
  const parallax = () => river.evaluate((el) => ['--rx', '--ry'].map((k) => getComputedStyle(el).getPropertyValue(k).trim()))
  await page.mouse.move(500, 570)
  await page.waitForFunction(() => Number(getComputedStyle(document.querySelector('.river')).getPropertyValue('--rx')) !== 0)
  await page.evaluate(() => { document.documentElement.dataset.v2Motion = 'off' })
  assert.deepEqual(await parallax(), ['0', '0'])
  await page.evaluate(() => { document.documentElement.dataset.v2Motion = 'on' })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  assert.deepEqual(await parallax(), ['0', '0'])

  const pressKnob = async () => {
    await knob.scrollIntoViewIfNeeded()
    const start = center(await knob.boundingBox())
    await page.mouse.move(start.x, start.y)
    const point = await page.waitForFunction(async () => {
      const slider = document.querySelector('.river-knob')
      if (!slider) return null
      const before = slider.getBoundingClientRect()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const after = slider.getBoundingClientRect()
      const x = after.x + after.width / 2
      const y = after.y + after.height / 2
      if (Math.hypot(x - before.x - before.width / 2, y - before.y - before.height / 2) > 0.25) return null
      return document.elementFromPoint(x, y) === slider ? { x, y } : null
    })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...await point.jsonValue(), button: 'left', buttons: 1, clickCount: 1 })
    await point.dispose()
    await page.locator('.river-knob.is-dragging').waitFor()
  }
  const releaseMouse = (point) =>
    cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: 1 })
  const last = nodes.last()
  const end = center(await last.boundingBox())
  await pressKnob()
  await releaseMouse(end)
  await page.waitForFunction(() => document.querySelector('.river .river-node:last-of-type')?.getAttribute('aria-pressed') === 'true')
  assert.equal(await last.getAttribute('aria-pressed'), 'true', 'release position must be used without a final pointermove')
  assert.equal(await page.locator('.river-knob.is-dragging').count(), 0)
  await knob.focus()
  const scrollY = await page.evaluate(() => window.scrollY)
  await knob.press('ArrowUp')
  assert.equal(await nodes.nth(1).getAttribute('aria-pressed'), 'true')
  assert.equal(await page.evaluate(() => window.scrollY), scrollY)
  console.log('PASS pointerup snapping and keyboard selection with reduced motion')

  // Observe the native mouse pointer ID and dispatch each interruption while it holds capture.
  for (const event of ['pointercancel', 'lostpointercapture']) {
    await page.evaluate(() => {
      window.addEventListener('pointerdown', (e) => { window.testPointerId = e.pointerId }, { once: true })
    })
    await pressKnob()
    const pointerId = await page.evaluate(() => window.testPointerId)
    await knob.dispatchEvent('pointerup', { pointerId: pointerId + 1, clientX: end.x, clientY: end.y })
    assert.equal(await page.locator('.river-knob.is-dragging').count(), 1, 'unrelated pointer must not end drag')
    await knob.dispatchEvent(event, { pointerId })
    await page.locator('.river-knob.is-dragging').waitFor({ state: 'hidden' })
    await releaseMouse(end)
    assert.equal(await nodes.nth(1).getAttribute('aria-pressed'), 'true')
  }
  console.log('PASS pointer cancellation, capture loss and unrelated pointer events')

  const reads = await river.evaluate(async (el) => {
    const path = el.querySelector('.river-line')
    const original = path.getPointAtLength
    let reads = 0
    path.getPointAtLength = (distance) => {
      reads++
      return original.call(path, distance)
    }
    try {
      for (let i = 0; i < 60; i++) {
        el.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 430 + i, clientY: 580 }))
      }
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      return reads
    } finally {
      delete path.getPointAtLength
    }
  })
  assert.ok(reads > 0 && reads <= 8, '60 move events should share one locally refined path lookup, got ' + reads + ' reads')
  console.log('PASS cached river path and frame coalescing (' + reads + ' SVG reads for 60 moves)')

  assert.ok(await imagesLoaded(), 'all displayed images should decode')
  assert.deepEqual(assetRequests, [], 'no external or local companion files requested')
  assert.deepEqual(errors, [], 'no page or network errors')
  console.log('PASS offline journey without companion requests or page errors')

  await page.evaluate(() => {
    const key = 'prismagent.demo.v2'
    const state = JSON.parse(localStorage.getItem(key))
    const version = state.versions.find(item => item.id === 'sample-v2')
    const notes = (label, text) => Array.from({ length: 3 }, (_, i) => ({
      id: label + i,
      text: label + (i + 1) + '。' + text.repeat(2),
    }))
    version.reasons = notes('理由', '先检查公开数据的字段说明和不同年份的收集口径，再决定是否适合这个研究问题。')
    version.conditions = notes('条件', '只有确认样本范围、缺失值比例和授权说明后，才进入分析与写作阶段。')
    localStorage.setItem(key, JSON.stringify(state))
  })
  await resize({ width: 1280, height: 720 })
  await page.reload()
  await click('认知时间机器')
  await click('时间轴')
  await nodes.nth(1).click()
  assert.equal(await page.locator('.river-panel .river-field').count(), 6)
  assert.ok(await page.locator('.river-panel').evaluate(panel =>
    panel.getBoundingClientRect().bottom <= document.querySelector('.history-content > .record').getBoundingClientRect().top,
  ), 'records must begin below a long judgment panel')
  await page.locator('.river-compare').click()
  await page.locator('.river-compare-page').waitFor()
  await click('← 返回时间轴')
  assert.ok(await page.locator('.river-compare').evaluate(el => document.activeElement === el))
  assert.equal(await nodes.nth(1).getAttribute('aria-pressed'), 'true')
  console.log('PASS a six-item judgment at 1280×720 leaves comparison clickable')

  const closeHistory = page.getByRole('dialog', { name: '认知时间机器' }).getByRole('button', { name: '关闭', exact: true })
  await closeHistory.click()
  await resize({ width: 375, height: 812 })
  await click('认知时间机器')
  await click('时间轴')
  await nodes.nth(2).waitFor()
  assert.ok(await nodes.count() >= 3)
  for (const node of await nodes.all()) {
    const name = await node.getAttribute('aria-label')
    await tapOffset(node, 8, -8)
    await page.getByRole('button', { name, exact: true, pressed: true }).waitFor()
  }
  const mobileKnob = await touchTarget(knob)
  const selectedNode = center(await nodes.last().boundingBox())
  const upstream = center(await nodes.first().boundingBox())
  const shift = mobileKnob.x - selectedNode.x
  await touch('touchStart', { x: mobileKnob.x + 8, y: mobileKnob.y })
  await page.locator('.river-knob.is-dragging').waitFor()
  await touch('touchMove', { x: upstream.x + shift, y: upstream.y })
  await touch('touchEnd')
  await page.locator('.river-knob.is-dragging').waitFor({ state: 'hidden' })
  assert.equal(await nodes.first().getAttribute('aria-pressed'), 'true')
  console.log('PASS adjacent river nodes and the offset drag cursor are individually touchable at 375px')

  await closeHistory.click()
  await home()
  await resize(viewport)
  await click('个人中心')
  await click('个性化设置')
  for (const width of [1280, 375, 320]) {
    await resize({ width, height: 812 })
    const row = await page.locator('.motion-options').evaluate(el => ({
      tops: [...el.children].map(option => option.getBoundingClientRect().top),
      width: el.clientWidth,
      contentWidth: el.scrollWidth,
      labels: [...el.querySelectorAll('span')].map(label => label.getBoundingClientRect().toJSON()),
    }))
    assert.equal(new Set(row.tops).size, 1)
    assert.equal(row.tops.length, 3)
    assert.ok(row.contentWidth <= row.width + 1, `motion choices overflow at ${width}px: ${JSON.stringify(row)}`)
    assert.ok(row.labels.every(label => label.width > label.height * 1.7))
  }
  assert.equal(await page.getByLabel('上传背景图片').count(), 0)
  assert.equal(await page.getByRole('button', { name: '主题选择' }).count(), 0)
  console.log('PASS the three motion choices fit a single row on desktop and narrow screens')

  await home()
  await resize({ width: 1280, height: 720 })
  const longTopic = '我想在问卷和公开数据之间选择科研题目还要考虑进度与样本来源'.repeat(3).slice(0, 80)
  assert.match(longTopic, /^\p{Script=Han}{80}$/u)
  await page.getByLabel('此刻的问题').fill(longTopic)
  await click('开始认知勘探')
  await generateBoard()
  assert.equal(await page.locator('.v2-board-topic').innerText(), longTopic)
  const filters = page.locator('.v2-filters')
  const start = page.getByRole('button', { name: '开始勘探', exact: true })
  for (const size of [{ width: 1280, height: 720 }, { width: 1440, height: 900 }, { width: 1920, height: 1080 }]) {
    await resize(size)
    const { startTop, filtersBottom } = await start.evaluate(button => ({
      startTop: button.getBoundingClientRect().top,
      filtersBottom: button.closest('.v2-progress').querySelector('.v2-filters').getBoundingClientRect().bottom,
    }))
    assert.ok(startTop >= filtersBottom - 0.5,
      'start must be below the filters at ' + size.width + '×' + size.height)
    for (const name of ['盲点', '有材料', '全部']) {
      const filter = filters.getByRole('button', { name, exact: true })
      await filter.click()
      assert.equal(await filter.getAttribute('aria-pressed'), 'true')
      assert.equal(await filters.locator('button[aria-pressed="true"]').count(), 1)
    }
  }
  await start.click()
  // begin() schedules the focus transfer on the next animation frame.
  await page.waitForFunction(() => document.activeElement?.matches('.pdf-strata-dig'))
  await assertTabFocus(page.locator('.pdf-strata-dig'))
  assert.deepEqual(errors, [], 'no errors after viewport changes, touch input or selecting motion preferences')
  assert.deepEqual(assetRequests, [], 'no external or local companion files requested')
  console.log('PASS all three filters are clickable with an 80-character matter at three desktop sizes')
} finally {
  await browser?.close()
  await rm(directory, { recursive: true, force: true })
}
