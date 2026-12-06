import assert from 'node:assert/strict'
import test from 'node:test'
import { uid } from '../../../packages/shared/src/domain/id.ts'
import { backend, observations, offline, openBrowser, scenarios, ui, viewports, workspace, matterSnapshot, readLabSelection } from './lib.mjs'
import { startFor, writeFor, addedRecord, checkConfiguration, checkCorrection, checkReference,
  checkExploration, checkWeekWrites, checkBlindEdits, explorationReasons, checkDraftSave } from './receipts.mjs'

const maxQuestionRounds = 20
const saved = backend ? '我的认知历程' : '保存的判断'
const drafts = '未保存的事项'
function historyPanel(dialog, tab) {
  if (backend) return tab === drafts ? dialog.locator('section.phase5-lists') : dialog.locator('.phase5-browser')
  return dialog.locator(`.history-content:has(> h2:text-is("${tab}"))`)
}

async function readRecords(dialog, tab) {
  const panel = historyPanel(dialog, tab)
  await panel.waitFor()
  const records = await panel.locator('.record').evaluateAll((cards, localDraft) => cards.map(card => {
    // The locked Demo renders draft cards keyed by matter ID. T11 owns the public DOM attribute online.
    const fiber = localDraft && Object.keys(card).find(key => key.startsWith('__reactFiber$'))
    const id = card.getAttribute('data-history-asset') ?? (fiber ? card[fiber]?.key : null)
    return { id, buttons:[...card.querySelectorAll('button')].map(b => b.innerText.trim()) }
  }), offline && tab === drafts)
  const ids = records.map(row => row.id)
  assert.ok(ids.every(id => typeof id === 'string' && id.trim()), tab + '有记录缺少 ID')
  assert.equal(new Set(ids).size, ids.length, tab + '有重复 ID')
  return records
}
const idsOf = async (dialog, tab) => new Set((await readRecords(dialog, tab)).map(r => r.id))

async function postFixture(page,path,command) {
  const result=await page.evaluate(async ({path,body})=>{
    const res=await fetch(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})
    return {status:res.status,...await res.json()}
  }, {path,body:{requestId:uid(),command}})
  assert.equal(result.status,200,command.type+' '+result.error?.code)
  return result.data
}
async function presetVersion(page,scenario) {
  const {created}=await postFixture(page,'/api/commands',{type:'start',entry:'lab',scenario:scenario.id,topic:'引用专用源事项'})
  const result=await postFixture(page,'/api/matters/'+created+'/commands',{type:'save',judgment:{
    stance:'先核实条件',reasons:[{id:uid(),text:'专用来源理由'}],conditions:[],confidence:'',next:''}})
  // The page already has a live subscription. Reload also checks that a persisted version is visible.
  await page.reload()
  return result.versionId
}

for (const viewport of viewports)
  for (const s of scenarios) {
    test(`${s.id} ${viewport.width} · 链 01 → 02 → 04`, async (t) => {
      const { page, errors, close, commands } = await openBrowser(viewport)
      const u = ui(page)
      let created
      t.after(close)
      await u.home()

      const preset = backend ? await presetVersion(page,s) : 'sample-v1'

      await t.test(`${s.id} 01 直达岔路：两路两条件，周数由程序计算`, async () => {
        const topic = await u.start(s, true)
        let selection
        if (backend) {
          created = await commands(next => startFor(next, s.id, topic, 'lab'))
          await page.getByRole('region',{name:'路线台账'}).waitFor()
          for (const label of s.conditions) await page.getByRole('checkbox',{name:new RegExp(label)}).waitFor()
          selection = await readLabSelection(page, created, s)
        }
        await u.configure(s)
        if (backend) await page.getByRole('heading',{name:'各路径结果'}).waitFor()
        else {
          await u.heading('认知岔路实验室')
          await u.text(/当前有利|当前不利|部分条件待核实|暂无法判断/)
          await u.click('调整条件')
          await u.dialog('调整条件').getByRole('heading',{name:'变量控制台'}).waitFor()
        }
        const edits = []
        for (const [values, expected] of s.weeks) {
          edits.push(...await u.fillWeeks(values))
          if (expected) await u.text(expected)
          // 清空一项后不能残留上一档的合计
          else await page.getByText(/合计 \d+ 周/).first().waitFor({ state: 'hidden' })
        }
        if (backend) {
          await commands(next => {
            checkConfiguration(next, created, selection.routes, selection.conditions)
            checkWeekWrites(next, created, edits)
          })
        }
      })
      await t.test(`${s.id} 02 更正为「${s.negative}」，解释已有结果，再撤销`, async () => {
        if (backend) {
          if(await u.btn('其他变量与约束').getAttribute('aria-expanded')!=='true') await u.click('其他变量与约束')
        }
        const label = s.conditions[0]
        const condition = page.getByRole('region', { name: label, exact: true })
        const selected = condition.getByRole('button', { pressed: true })
        const verified = condition.locator('[data-state="verified"]')
        const variable = await condition.getAttribute('data-variable-id')
        const initialValue = (await condition.locator('.v2-lab-segment button').allTextContents()).indexOf(s.positive)
        assert.ok(variable && initialValue >= 0)
        const valueChanged = await u.btn(s.positive, condition).getAttribute('aria-pressed') !== 'true'
        await u.click(s.positive, condition)
        const selectedBefore = await selected.innerText()
        const verifiedBefore = await verified.isVisible()
        assert.equal(selectedBefore, s.positive, label + '更正前选中正向值')
        assert.equal(verifiedBefore, false, label + '更正前待核实')

        const assistant = u.dialog('勘探助手')
        const picker = assistant.getByLabel('要更正的条件')
        await u.click('关闭',u.dialog(backend?'试算这条路的时间安排':'调整条件'))
        await u.click(backend?'问勘探助手':'打开勘探助手')
        if(backend) await assistant.getByText('纠正或补充事实',{exact:true}).click()
        await picker.selectOption({ label })
        const conditionId = await picker.inputValue()
        const value = (await assistant.locator('.fact-editor .btn-row button').allTextContents()).indexOf('确认：' + s.negative)
        assert.ok(conditionId && value >= 0)
        const before = backend && await matterSnapshot(page, created)
        const written=backend && page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/commands')&&r.request().postDataJSON().command.type==='correct')
        await u.click('确认：' + s.negative, assistant)
        if(written) {const res=await written; assert.equal(res.status(),200,await res.text())}
        await u.click('关闭', assistant)
        if(backend) { await u.click('试算这条路的时间安排'); if(await u.btn('其他变量与约束').getAttribute('aria-expanded')!=='true') await u.click('其他变量与约束') }
        else await u.click('调整条件')
        if(backend) await page.getByRole('tab',{name:'现实约束'}).click()
        await verified.waitFor()
        assert.equal(await selected.innerText(), s.negative, label + '更正后选中已核实值')

        await u.click('关闭',u.dialog(backend?'试算这条路的时间安排':'调整条件'))
        await u.click(backend?'问勘探助手':'打开勘探助手')
        if(backend) {
          await assistant.getByLabel('给勘探助手留言').fill('为什么这样算？')
          await u.click('发送给勘探助手',assistant)
          await assistant.locator('.v2-rail-message.is-agent').filter({hasText:'当前比较取决于已填写的条件'}).last().waitFor()
          await assistant.getByText('纠正或补充事实',{exact:true}).click()
        } else {
        await u.click('问问题', assistant)
        await assistant.getByLabel('想了解哪一处已有结果？').fill('为什么这样算？')
        await u.click('解释已有结果', assistant)
        await assistant.getByText(/按你确认的条件计算/).waitFor()
        await u.click('纠正或补充事实', assistant)
        }
        await picker.selectOption({ label })
        const correctionId = backend && addedRecord(before.corrections, (await matterSnapshot(page, created)).corrections,
          { condition:conditionId, value, undone:false })
        await u.click('撤销事实更正', assistant)
        await u.click('关闭', assistant)
        if(backend) { await u.click('试算这条路的时间安排'); if(await u.btn('其他变量与约束').getAttribute('aria-expanded')!=='true') await u.click('其他变量与约束') }
        else await u.click('调整条件')
        await Promise.all([
          condition.getByRole('button', { name: selectedBefore, exact: true, pressed: true }).waitFor(),
          verified.waitFor({ state: 'hidden' }),
        ])
        assert.deepEqual(
          { selected: await selected.innerText(), verified: await verified.isVisible() },
          { selected: selectedBefore, verified: verifiedBefore },
          label + '撤销后恢复更正前的选中值和核实状态',
        )
        if (backend) {
          await u.click('关闭',u.dialog('试算这条路的时间安排'))
          await commands(next => {
            if (valueChanged) writeFor(next, 'labValue', created, { id:variable, value:initialValue })
            checkCorrection(next, created, conditionId, value, '为什么这样算？', correctionId)
          })
          assert.equal((await matterSnapshot(page, created)).corrections.find(row => row.id === correctionId)?.undone, true)
        } else await u.click('关闭',u.dialog('调整条件'))
      })
      await t.test(`${s.id} 04 引用预置 V1，再撤销引用`, async () => {
        assert.ok(typeof preset === 'string' && preset.length, '缺少预置版本 ID')
        const dialog = u.dialog('认知时间机器')
        await u.click('认知时间机器')
        await u.click(saved, dialog)
        if(backend) await u.click('按列表查看记录',dialog)
        const keys = await idsOf(dialog, saved)
        assert.ok(keys.has(preset), '预置 V1 必须存在')
        const v1 = historyPanel(dialog, saved).locator('[data-history-asset=' + JSON.stringify(preset) + ']')
        const before = backend && await matterSnapshot(page, created)
        if(backend) await u.click('查看完整认知记录',v1)
        await u.click('引用到当前事项', backend ? dialog : v1)
        await u.click('确认引用')
        if(!backend) await u.text(/已引用/)
        await u.click('认知时间机器')
        if(backend) { await u.click('按列表查看记录',dialog); await u.click('查看完整认知记录',v1) }
        await u.btn('撤销引用', backend?dialog:v1).waitFor()
        const referenceId = backend && addedRecord(before.references, (await matterSnapshot(page, created)).references, { version:preset })
        await u.click('撤销引用', backend?dialog:v1)
        // 撤销后时间机器关闭；重新打开，同一条记录恢复为可引用，不再显示撤销入口
        await u.click('认知时间机器')
        await u.click(saved, u.dialog('认知时间机器'))
        if(backend) { await u.click('按列表查看记录',dialog); await u.click('查看完整认知记录',v1) }
        await u.btn('引用到当前事项', backend?dialog:v1).waitFor()
        assert.ok(await u.btn('引用到当前事项', backend?dialog:v1).isEnabled(), 'reference button usable again')
        assert.equal(await u.btn('撤销引用', v1).count(), 0)
        await u.click('关闭', u.dialog('认知时间机器'))
        if(!backend) await u.click('PrismAgent 首屏')
        if (backend) {
          await commands(next => checkReference(next, created, preset, referenceId))
          assert.ok(!(await matterSnapshot(page, created)).references.some(row => row.id === referenceId))
        }
      })
      assert.deepEqual(errors, [])
    })

    test(`${s.id} ${viewport.width} · 链 07 → 08`, async (t) => {
      const { page, errors, close, commands } = await openBrowser(viewport)
      const u = ui(page)
      let created
      t.after(close)
      let savedBefore, draftsBefore, acceptedId, seededBlind
      await u.home()

      await t.test(`${s.id} 07 问答达到门槛 → 五层剖面 → 盲点认可/补充/驳回 → 形成判断`, async () => {
        const topic = await u.start(s, false)
        await page.locator('.thread').waitFor()
        if (backend) created = await commands(next => startFor(next, s.id, topic, 'explore'))
        const answers = []
        const generate = backend ? page.getByRole('button',{name:'生成认知剖面',exact:true}).last() : u.btn('生成认知剖面')
        for (let round = 0; round < maxQuestionRounds && !(await generate.isVisible()); round++) {
          if(backend){ await Promise.race([generate.waitFor(),page.locator('.answer-sheet').waitFor()]); if(await generate.isVisible()) break }
          answers.push(await u.answerFirst(created))
        }
        assert.ok(await generate.isVisible(), `问答在 ${maxQuestionRounds} 轮内未达到门槛，最后一题：${answers.at(-1)?.question}`)
        await generate.click()
        await u.heading('认知剖面')
        let blindIndex=3
        if (backend) {
          const step=index=>page.locator('.review-step[data-layer="'+index+'"]:visible').first()
          await step(0).waitFor()
          assert.deepEqual([...new Set(await page.locator('.review-step').evaluateAll(rows=>rows.map(el=>Number(el.dataset.layer))))].sort(),[0,1,2,3,4])
          // The standard fake reviewer drops unsupported blind spots. Add two
          // explicit user-sourced examples through the normal authenticated API.
          for(const text of [s.blindNote+'（待核实）','需要核对备选方案的截止时间']) {
            await postFixture(page,'/api/matters/'+created+'/commands',{type:'assist',place:'board',mode:'add',kind:'可能没想到',text})
          }
          const snapshot=await matterSnapshot(page,created)
          seededBlind=[s.blindNote+'（待核实）','需要核对备选方案的截止时间'].map(text=>snapshot.clues.find(c=>c.text===text)?.id)
          assert.ok(seededBlind.every(Boolean))
          await step(3).click()
          await page.locator('.review-blind').waitFor()
          await page.locator('[data-profile-asset="'+seededBlind[0]+'"]').last().waitFor({state:'attached'})
          const more=page.getByText(/^展开其余 .* 条盲区$/)
          if(await more.isVisible())await more.click()
        } else {
        await page.getByText(/勘探完成|没找到目标团队的可核对材料/).first().waitFor({ timeout: 16000 })
        assert.equal(await page.locator('.v2-layer-list li').count(), 5, 'five strata')
        await page.getByRole('button', { name: '开始勘探' }).click()
        blindIndex = (await page.locator('.v2-layer-list button').evaluateAll(buttons =>
          buttons.map(button => button.getAttribute('aria-label')))).indexOf('直接查看盲点')
        assert.ok(blindIndex >= 0)
        await u.click('直接查看盲点')
        await u.heading('盲点')
        }
        const first = backend?page.locator('.review-blind .v2d-entry[data-profile-asset="'+seededBlind[0]+'"]').first():page.locator('.v2d-entry').first()
        acceptedId = await first.getAttribute('data-profile-asset')
        assert.ok(acceptedId)
        await u.click('认可', first)
        await first.getByText('我的标记 · 已认可').waitFor()
        await u.click('补充', first)
        await first.getByLabel('补充内容').fill(s.blindNote)
        await u.click('保存补充', first)
        await first.locator('li,p').filter({hasText:s.blindNote}).last().waitFor()
        const before = await page.locator('.v2d-entry').count()
        const second = backend?page.locator('.review-blind .v2d-entry[data-profile-asset="'+seededBlind[1]+'"]').first():page.locator('.v2d-entry').nth(1)
        const removedId = await second.getAttribute('data-profile-asset')
        assert.ok(removedId && removedId !== acceptedId)
        await u.click('驳回', second)
        await u.click('确认驳回')
        await page.waitForFunction((n) => document.querySelectorAll('.v2d-entry').length < n, before)
        if(backend) await page.locator('.layer-return:visible').first().click(); else await u.click('返回地层')
        // 判断弹窗打开后挡住顶栏，先为 08 记录已保存版本。
        const tm = u.dialog('认知时间机器')
        await u.click('认知时间机器')
        await u.click(saved, tm)
        if(!backend) await historyPanel(tm, saved).locator('.record').first().waitFor()
        savedBefore = await idsOf(tm, saved)
        await u.click(drafts, tm)
        draftsBefore = await idsOf(tm, drafts)
        await u.click('关闭', tm)
        await u.click(backend?'写下当前判断':'形成我的判断')
        await u.heading(backend?'我此刻的判断':'形成我的判断')
        if (backend) {
          await commands(next => {
            if(backend){ for(const answer of answers)writeFor(next,'answer',created,answer);next('board',created) }
            else checkExploration(next, created, answers, blindIndex)
            checkBlindEdits(next, created, acceptedId, removedId, s.blindNote)
          })
        }
      })
      await t.test(`${s.id} 08 拒存 → 未保存的事项 → 继续 → 主动保存后才有一版`, async () => {
        const tm = u.dialog('认知时间机器')
        assert.ok(savedBefore && draftsBefore?.size, '07 须先取得版本和草稿 ID 全集')
        await u.click(backend?'不保存，返回草稿':'不保存，结束')
        const draftPanel = historyPanel(tm, drafts)
        const draftCards = draftPanel.locator('.record')
        await draftCards.first().waitFor()
        // 本链在全新浏览器上下文里只建了 07 这一个事项
        const records = await readRecords(tm, drafts)
        assert.equal(records.length, 1, '只有 07 的草稿')
        const [{ id, buttons }] = records
        assert.deepEqual(new Set([id]), draftsBefore, '拒存保留同一草稿 ID')
        assert.deepEqual(buttons, ['继续事项','删除事项'])
        await u.click(saved, tm)
        assert.deepEqual(await idsOf(tm, saved), savedBefore)
        await u.click(drafts, tm)
        const index = (await readRecords(tm, drafts)).findIndex(record => record.id === id)
        assert.ok(index >= 0)
        await u.click('继续事项', draftCards.nth(index))
        await u.heading('认知剖面')
        await u.click(backend?'写下当前判断':'形成我的判断')
        const panel = u.dialog(backend?'我此刻的判断':'形成我的判断')
        const texts = locator => locator.evaluateAll(inputs => inputs.map(el => el.value))
        const shown = {
          stance:await panel.getByLabel('我的判断', {exact:true}).inputValue(),
          reasons:(await texts(panel.getByLabel(/^理由 \d+$/))).filter(text => text.trim()),
          conditions:await texts(panel.getByLabel(/^成立条件 \d+$/)),
          confidence:await panel.getByLabel('信心（可选）').inputValue(),
          next:await panel.getByLabel('下一步（可选）').inputValue(),
        }
        const reasons = backend && explorationReasons(await matterSnapshot(page, created), acceptedId, shown.reasons)
        await u.click(backend?'保存我的判断':'存入时间机器')
        if(backend){ await u.click('查看历史判断',panel); await u.click('按列表查看记录',tm) }
        await historyPanel(tm, saved).waitFor()
        const after = await idsOf(tm, saved)
        const added = [...after].filter(key => !savedBefore.has(key))
        assert.equal(added.length, 1, '主动保存恰好新增一个版本')
        assert.deepEqual(after, new Set([...savedBefore, ...added]))
        await u.click(drafts, tm)
        assert.deepEqual(await idsOf(tm, drafts), new Set([...draftsBefore].filter(key => key !== id)))
        await u.click('关闭', tm)
        if (backend) {
          assert.equal(id, created, '继续和保存必须属于本链创建的事项')
          const version = (await workspace(page)).state.versions.find(row => row.id === added[0])
          assert.ok(version, '工作区缺少页面新增版本')
          assert.deepEqual({ stance:version.stance, reasons:version.reasons.map(r => r.text),
            conditions:version.conditions.map(c => c.text), confidence:version.confidence, next:version.next }, shown)
          await commands(next => checkDraftSave(next, id, added[0], version, reasons))
        }
      })
      assert.deepEqual(errors, [])
    })
  }
