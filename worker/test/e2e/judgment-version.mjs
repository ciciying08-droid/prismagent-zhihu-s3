// Save two revisions from the competition artwork, then compare history and export.
import assert from 'node:assert/strict'
import {openBrowser, ui, scenarios, viewports, workspace, matterSnapshot} from './lib.mjs'

for (const s of scenarios) for (const viewport of viewports) {
  const {page,close,errors}=await openBrowser(viewport)
  try {
    const u=ui(page)
    await u.home()
    await u.start(s,true)
    await u.configure(s)
    const versions=[]
    for (let i=0;i<2;i++) {
      if(i) await page.getByRole('button',{name:'试算这条路的时间安排'}).click()
      const [inputs,expected]=s.weeks[i]
      await u.fillWeeks(inputs)
      await u.text(expected)
      await u.click('关闭',u.dialog('试算这条路的时间安排'))
      await u.click('形成我的判断')
      const form=u.dialog('我此刻的判断')
      await form.getByLabel('我的判断',{exact:true}).fill('验证判断 '+(i+1))
      await form.getByLabel('理由 1',{exact:true}).fill('手工记录理由')
      const uncertainty=s.id+' 仍待核实 '+(i+1)
      await form.getByLabel('仍存在的不确定性').fill(uncertainty)
      const [response]=await Promise.all([page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/commands')&&r.request().postDataJSON().command.type==='save'),u.click('保存我的判断',form)])
      const body=await response.json()
      const submitted=response.request().postDataJSON().command.judgment
      if (!response.ok() && submitted.experiment) {
        const current=await matterSnapshot(page,submitted.experiment.matter)
        console.error(JSON.stringify({scenario:s.id,width:viewport.width,version:i+1,traceId:body.traceId,
          submittedSeq:submitted.experiment.seq,currentSeq:current.seq,submittedValues:submitted.experiment.snapshot.values,
          currentValues:current.values,currentMetrics:current.metrics}))
      }
      assert.equal(response.status(),200,JSON.stringify(body.error))
      const version=(await workspace(page)).state.versions.find(v=>v.id===body.data.versionId)
      assert.equal(version.uncertainty,uncertainty)
      assert.deepEqual(version.experiment,submitted.experiment)
      assert.ok(version.experiment.snapshot.results.some(row=>expected.test(row.feasibility)))
      versions.push({id:version.id,uncertainty,experiment:version.experiment,traceId:body.traceId})
      await u.click('查看历史判断',form)
      await u.click('关闭',u.dialog('认知时间机器'))
    }
    await page.reload()
    await page.getByRole('button',{name:'形成我的判断',exact:true}).first().waitFor()
    await u.click('认知时间机器')
    const history=u.dialog('认知时间机器')
    await u.click('按列表查看记录',history)
    const exported=await page.evaluate(async()=>(await fetch('/api/me/export')).json())
    for (const v of versions) {
      await u.click('查看完整认知记录',history.locator('[data-history-asset="'+v.id+'"]'))
      await history.getByText('仍存在的不确定性 · '+v.uncertainty).waitFor()
      await history.getByText('关联实验',{exact:true}).click()
      for(const result of v.experiment.snapshot.results) await history.getByText(result.route.text+' · '+result.feasibility,{exact:true}).waitFor()
      const frozen=JSON.parse(exported.versions.find(row=>row.versionId===v.id).snapshotJson)
      assert.deepEqual(frozen.experiment,v.experiment)
      assert.equal(frozen.uncertainty,v.uncertainty)
      await u.click('← 返回认知历程',history)
    }
    assert.deepEqual(errors,[])
    console.log(JSON.stringify({scenario:s.id,width:viewport.width,versions:versions.map(({id,traceId})=>({id,traceId}))}))
  } finally {await close()}
}
