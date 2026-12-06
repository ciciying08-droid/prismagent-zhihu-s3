import { exports } from 'cloudflare:workers'
import { expect, it } from 'vitest'
import { uuidv7 } from '../../../src/lib/ids'
import { matterEvents } from '../helpers/matter-events'

it.each(['career','research'])('%s persists the user’s structured review and rejects stale edits',async scenario=>{
  const base='https://prism.test/api/'
  const session=await exports.default.fetch(base+'session',{method:'POST',body:'{}'})
  const cookie=session.headers.get('set-cookie')!.split(';')[0]
  const execute=(path:string,command:object,expectedRevision?:number)=>exports.default.fetch(base+path,{method:'POST',
    headers:{cookie},body:JSON.stringify({requestId:uuidv7(),command,expectedRevision})})
  const start=await execute('commands',{type:'start',scenario,topic:'复核专用事项',entry:'lab'})
  const {data:{created}}=await start.json() as {data:{created:string}}
  const path='matters/'+created+'/commands'
  const patch=(review:object,reviewRevision:number)=>execute(path,{type:'geoAnnotate',key:'decision-review',review},reviewRevision)
  const fields={lean:'先核实资源'}
  const first={fields,claim:{topic:'复核专用事项',fields}}
  expect((await patch(first,0)).status).toBe(200)
  expect((await patch({comparisons:{foreign:{personal:'',status:'符合',relation:'支持',target:'p1',difference:'',basis:''}}},1)).status).toBe(404)
  expect((await execute(path,{type:'material',text:'本事项专用证据'})).status).toBe(200)
  const materialExport=await exports.default.fetch(base+'me/export',{headers:{cookie}})
  const material=(await materialExport.json() as {matters:{evidence:{evidenceId:string}[]}[]}).matters[0].evidence[0].evidenceId
  const later={premises:[{id:'p1',text:'需要四周验证'}],confirmedPremises:'[{"id":"p1","text":"需要四周验证"}]',
    comparisons:{[material]:{personal:'需要四周',status:'符合',relation:'支持',target:'p1',difference:'',basis:'人工复核依据'}}}
  expect((await patch(later,1)).status).toBe(200)
  expect((await patch({claim:null},1)).status).toBe(409)
  for await (const event of matterEvents(cookie,created)) {
    expect(event.type).toBe('snapshot')
    if(event.type==='snapshot') expect(event.matter.geoV2?.annotations['decision-review']).toMatchObject({reviewRevision:2,review:{...first,...later}})
    break
  }
  const download=await exports.default.fetch(base+'me/export',{headers:{cookie}})
  expect(await download.text()).toContain('人工复核依据')
  expect((await execute('commands',{type:'deleteDraft',id:created})).status).toBe(200)
  const after=await exports.default.fetch(base+'me/export',{headers:{cookie}})
  expect(await after.text()).not.toContain('人工复核依据')
})
