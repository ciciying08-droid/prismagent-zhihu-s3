// Exercise the release artwork and the same-origin Worker with a new visitor per case.
import assert from 'node:assert/strict'
import { uid } from '../../../packages/shared/src/domain/id.ts'
import { openBrowser, matterSnapshot, scenarios, target, ui, viewports } from './lib.mjs'
assert.ok(target.startsWith('http'), '需要已验证的假上游服务')

for (const scenario of scenarios) for (const viewport of viewports) {
  const {page, errors, close} = await openBrowser(viewport)
  const traces = []
  try {
    const controls = ui(page)
    const button = name => page.getByRole('button', {name, exact:true}).first()
    async function write(type, action) {
      const receipt = page.waitForResponse(r => r.request().method() === 'POST' &&
        r.url().endsWith('/commands') && r.request().postDataJSON().command.type === type)
      const [response] = await Promise.all([receipt, action()])
      const body = await response.json()
      assert.equal(response.status(), 200, type + ' ' + body.error?.code)
      assert.ok(body.traceId)
      traces.push({type,traceId:body.traceId})
      return body.data
    }
    const open = index => page.locator('.review-step[data-layer="'+index+'"]:visible').first().click()
    const card = id => page.locator('.review-evidence-card[data-profile-asset="'+id+'"]')
    async function expandCard(id, group) {
      if (!await card(id).count() && group) await group.getByRole('button', {name:/展开其余/}).click()
      const summary=card(id).locator('.review-evidence-summary')
      if(await summary.getAttribute('aria-expanded')!=='true') await summary.click()
      return card(id)
    }
    const paste = text => write('material',()=>page.evaluate(async ({created,requestId,text})=>{
      const response=await fetch('/api/matters/'+created+'/commands',{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({requestId,command:{type:'material',text}}),
      })
      await response.json()
    },{created,requestId:uid(),text}))
    const saveReview = (review, expectedRevision) => write('geoAnnotate',()=>page.evaluate(async ({created,requestId,review,expectedRevision})=>{
      const response=await fetch('/api/matters/'+created+'/commands',{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({requestId,expectedRevision,command:{type:'geoAnnotate',key:'decision-review',review}}),
      })
      await response.json()
    },{created,requestId:uid(),review,expectedRevision}))
    await controls.home()
    const {created} = await write('start', () => controls.start(scenario,false))
    const post = (command, expectedRevision) => page.evaluate(async ({created, body}) => {
      const response = await fetch('/api/matters/'+created+'/commands', {
        method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body),
      })
      await response.json()
    }, {created, body:{requestId:uid(), command, expectedRevision}})
    const ledger = []
    for (const label of scenario.routes) {
      ledger.push(await write('route',()=>post({type:'route',op:'add',label},0)))
    }
    await write('route',()=>post({type:'route',op:'lean',id:ledger[0].id},ledger[0].revision))
    for (let i=0;i<6;i++) {
      const generate=button('生成认知剖面')
      await Promise.race([generate.waitFor(),page.locator('.answer-sheet').waitFor()])
      if (await generate.isVisible()) break
      await write('answer', () => controls.answerFirst(created))
      await page.waitForFunction(() => !document.querySelector('.answer-sheet') ||
        !document.querySelector('.answer-sheet button[type=submit]')?.disabled)
    }
    // Subscribe before generation and keep the raw event order independently of React.
    const beforeVersions=await page.evaluate(async()=> (await (await fetch('/api/workspace')).json()).data.state.versions.length)
    await page.evaluate(id=>new Promise((resolve,reject)=>{
      const stream=new EventSource('/api/matters/'+id+'/events')
      const probe=window.reviewProbe={beforeA4:[],events:0,stream}
      let phase
      for(const type of ['snapshot','patch','node'])stream.addEventListener(type,event=>{
        const row=JSON.parse(event.data)
        const state=row.matter??row.set??{}
        if(state.generation?.A4)phase=state.generation.A4
        if(phase!=='running'&&phase!=='completed'){
          for(const node of row.node?[row.node]:state.clues??[])if(node.kind==='可能没想到')probe.beforeA4.push(node.id)
        }
        probe.events++
        if(type==='snapshot')resolve()
      })
      stream.onerror=()=>reject(Error('独立观测流未就绪'))
    }),created)
    await write('board',()=>button('生成认知剖面').click())
    await page.locator('.review-step').first().waitFor()
    const layers=new Set(await page.locator('.review-step').evaluateAll(nodes=>nodes.map(n=>n.dataset.layer))).size

    await open(0)
    await write('geoAnnotate',()=>button('确认原始主张').click())
    await page.getByText('原始主张已确认',{exact:true}).waitFor()
    await open(2)
    await page.getByRole('button',{name:/添加前提/}).click()
    const premise='专用复核前提 '+scenario.id
    await page.getByRole('dialog').getByRole('textbox').fill(premise)
    await write('geoAnnotate',()=>button('保存').click())
    await write('geoAnnotate',()=>button('保存已认可的前提').click())
    await page.getByText('前提已确认',{exact:true}).waitFor()

    // The fake A2 recognizes this explicit two-claim fixture and attaches opposite
    // relationships to its two targets. The second material remains undetermined.
    const claims=(await matterSnapshot(page,created)).clues.filter(node=>
      node.layer==='claim'&&node.source==='user'&&!node.missingSlot&&node.said!=='限制'&&!node.text.includes('；'))
    const supported=claims.find(row=>row.lean)??claims.find(row=>!row.said)
    const contradicted=claims.find(row=>row.id!==supported.id)
    const targetId=!supported.said?'claim':supported.id
    const materialTarget='「'+supported.text+'」'
    const {review: before, reviewRevision}= (await matterSnapshot(page,created)).geoV2.annotations['decision-review']
    const fillers={}
    for (let i=0;i<6;i++) {
      const {evidenceId:id}=await paste('用于填满反对栏的材料 '+i)
      fillers[id]={target:'claim',relation:'反驳',status:'尚未确认',personal:'',difference:'',
        basis:JSON.stringify([before.claim.topic,before.claim,before.confirmedPremises])}
    }
    await saveReview({comparisons:fillers},reviewRevision)
    const {evidenceId}=await paste(supported.text+'；'+contradicted.text+'与记录不符。')
    const {evidenceId:manualId}=await paste('仅供参考的一段材料，没有明确对应的主张。')
    await open(1)
    const first=await expandCard(evidenceId)
    const accept=first.getByRole('button',{name:'确认这个判断',exact:true})
    const edit=first.getByRole('button',{name:'不对，我来改'})
    const opposition=page.locator('.review-evidence-group[data-column="反对或限制原始主张与前提"]')
    const conditionLabel='这条材料在什么条件下适用？'
    await first.getByText('这条材料支持'+materialTarget+'。',{exact:false}).waitFor()
    await first.getByRole('button',{name:'认可',exact:true}).waitFor()
    assert.equal(await first.getByRole('button',{name:'认可，保存',exact:true}).count(),0)
    await first.locator('dt.evidence-source-limit').getByText('适用条件',{exact:true}).waitFor()
    assert.equal(await first.getByText(contradicted.text,{exact:true}).count(),1)
    const prefilled={
      target:targetId,relation:'支持',personal:'',status:'尚未确认',difference:contradicted.text,
      basis:JSON.stringify([before.claim.topic,before.claim,before.confirmedPremises,
        ...(!supported.said?[]:[[supported.id,supported.text,supported.revision??null]])]),
    }
    const directEdit=scenario.id==='career'
    if (directEdit) {
      await edit.click()
    } else {
      await write('geoAnnotate',()=>accept.click())
      await first.getByText('已确认：这条材料支持'+materialTarget,{exact:true}).waitFor()
      assert.deepEqual((await matterSnapshot(page,created)).geoV2.annotations['decision-review'].review.comparisons[evidenceId],prefilled)
      await first.getByRole('button',{name:'修改核对结果',exact:true}).click()
    }

    const relation=directEdit?'限定':'反驳'
    const correction='需缩小本次验证范围'
    const personal='我的数据来自同一团队'
    const movedConfirmation=relation==='限定'?'已确认：这条材料说明'+materialTarget+'的适用范围有限':'已确认：这条材料反驳'+materialTarget
    await first.locator('dd.evidence-source-limit').waitFor({state:'hidden'})
    await first.getByLabel('它和这一条有什么关系？').selectOption(relation)
    await first.getByLabel(conditionLabel).fill(correction)
    await first.getByLabel('我的情况（选填）').fill(personal)
    await first.getByLabel('适合我的情况吗？').selectOption('存在差异')
    await opposition.getByRole('button',{name:'展开其余 1 条',exact:true}).waitFor()
    await write('geoAnnotate',()=>first.getByRole('button',{name:'保存核对结果',exact:true}).click())
    const moved=opposition.locator('[data-profile-asset="'+evidenceId+'"]')
    await moved.getByText(movedConfirmation,{exact:true}).waitFor()
    await page.waitForFunction(id=>document.activeElement?.matches('.evidence-comparison-confirmation') &&
      document.activeElement.closest('[data-profile-asset]')?.dataset.profileAsset===id,evidenceId)
    assert.equal(await moved.locator('.review-evidence-summary').getAttribute('aria-expanded'),'true')
    const foldToggle=opposition.getByRole('button',{name:/^展开其余 \d+ 条$/})
    assert.equal(await foldToggle.getAttribute('aria-expanded'),'false')

    const other=page.locator('.review-evidence-group[data-column="other"]')
    await other.waitFor()
    const more=other.getByRole('button',{name:/展开其余/})
    if(!await card(manualId).count()&&await more.count()) await more.click()
    const manual=await expandCard(manualId)
    await manual.getByText('AI 没判断出这条材料对应哪一条，请你选。',{exact:true}).waitFor()
    assert.equal(await manual.getByRole('button',{name:'确认这个判断'}).count(),0)
    await manual.getByLabel('它对应哪一条？').selectOption({label:premise})
    await manual.getByLabel('它和这一条有什么关系？').selectOption('限定')
    await manual.getByLabel(conditionLabel).fill(correction)
    await manual.getByLabel('适合我的情况吗？').selectOption('存在差异')
    await write('geoAnnotate',()=>manual.getByRole('button',{name:'保存核对结果'}).click())

    const saved=(await matterSnapshot(page,created)).geoV2.annotations['decision-review']
    assert.equal(saved.reviewRevision,directEdit?6:7)
    assert.equal(saved.review.claim.topic,(await matterSnapshot(page,created)).topic)
    assert.deepEqual(JSON.parse(saved.review.confirmedPremises),saved.review.premises)
    const final=await matterSnapshot(page,created)
    assert.equal(final.generation.A4,'completed')
    const boardEvidence=await page.evaluate(async()=>{
      const probe=window.reviewProbe
      probe.stream.close()
      return {beforeA4:probe.beforeA4,events:probe.events,versions:(await (await fetch('/api/workspace')).json()).data.state.versions.length}
    })
    assert.ok(boardEvidence.events>1)
    const observation={layers,beforeA4:boardEvidence.beforeA4,pins:final.pins.map(p=>p.id),
      judgmentVersionDelta:boardEvidence.versions-beforeVersions,events:boardEvidence.events}
    const comparison=saved.review.comparisons[evidenceId]
    assert.deepEqual(comparison,{...prefilled,relation,status:'存在差异',personal,difference:correction})
    const manuallySaved=saved.review.comparisons[manualId]
    assert.equal(manuallySaved.target,saved.review.premises.find(row=>row.text===premise).id)
    assert.equal(manuallySaved.relation,'限定')
    assert.equal(manuallySaved.personal,'')
    await page.reload()
    await open(1)
    const restored=await expandCard(evidenceId,opposition)
    await restored.getByText(movedConfirmation,{exact:true}).waitFor()
    const restoredManual=await expandCard(manualId,opposition)
    await restoredManual.getByRole('button',{name:'修改核对结果'}).click()
    assert.equal(await restoredManual.getByLabel(conditionLabel).inputValue(),correction)
    assert.equal(await restoredManual.getByLabel('适合我的情况吗？').inputValue(),'存在差异')
    const download=()=>page.evaluate(async()=> (await fetch('/api/me/export')).json())
    const exported=(await download()).matters.find(row=>row.state.matterId===created)
    assert.deepEqual(exported.annotations.find(a=>a.targetKey==='decision-review').review,saved.review)

    await open(2)
    await button('修改前提 '+premise).click()
    await page.getByRole('dialog').getByRole('textbox').fill(premise+'（已调整）')
    await write('geoAnnotate',()=>button('保存').click())
    await open(1)
    const stale=await expandCard(evidenceId)
    await stale.getByText('主张或前提已有变化，请重新核对。',{exact:true}).waitFor()
    assert.equal(await edit.count(),0)
    assert.equal(await accept.count(),0)
    assert.equal(await stale.getByLabel('它对应哪一条？').inputValue(),targetId)
    assert.equal(await stale.getByLabel('它和这一条有什么关系？').inputValue(),relation)
    assert.equal(await stale.getByLabel(conditionLabel).inputValue(),correction)
    assert.equal(await stale.getByLabel('适合我的情况吗？').inputValue(),'存在差异')
    assert.equal(await stale.getByLabel('我的情况（选填）').inputValue(),personal)
    const staleManual=await expandCard(manualId,other)
    await staleManual.getByText('原来对应的那条已被修改或删除，请重新选择。',{exact:true}).waitFor()
    assert.equal(await staleManual.getByLabel('它对应哪一条？').inputValue(),'')
    assert.equal(await staleManual.getByLabel('它和这一条有什么关系？').inputValue(),'限定')
    assert.equal(await staleManual.getByRole('button',{name:'保存核对结果'}).isDisabled(),true)
    const deleted = await page.evaluate(async body => {
      const response = await fetch('/api/commands', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)})
      return {status:response.status, traceId:(await response.json()).traceId}
    }, {requestId:uid(), command:{type:'deleteDraft',id:created}})
    assert.equal(deleted.status,200)
    traces.push({type:'deleteDraft',traceId:deleted.traceId})
    assert.ok(!(await download()).matters.some(row=>row.state.matterId===created))
    assert.deepEqual(errors,[])
    console.log(JSON.stringify({scenario:scenario.id,width:viewport.width,created,revision:saved.reviewRevision,observation,traces}))
  } finally {await close()}
}
