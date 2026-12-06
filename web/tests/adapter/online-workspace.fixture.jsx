import React from 'react'
import {createRoot} from 'react-dom/client'
import {App} from '../../src/App'
import {localClient} from '../../src/api/local'
import {createRemoteClient} from '../../src/api/remote'

const scenario='research'
const {created}=await localClient.execute({type:'start',scenario,topic:'科研方案'},null)
const {scenarios}=await localClient.read()
const {routes,conditions}=scenarios.research
await localClient.execute({type:'configure',routes,conditions},created)
const {seen,versionCount,...local}=(await localClient.read()).state.matters.find(x=>x.id===created)
const matter={...local,id:'m',seq:3,modelMode:'live',reasons:local.reasons.map(r=>({...r,revision:1})),
  messages:[{id:'a',kind:'intro',role:'ai',done:false,text:'甲乙'}]}
const summary={id:'m',topic:matter.topic,draft:true,updated:matter.updated,expiresAt:matter.updated+604800000,scenario,entry:'lab'}
const version={id:'v',number:1,matter:'m',topic:'线上已保存判断',time:1,stance:'先核对样本',
  reasons:[],conditions:[],clues:[],pins:[],profiles:[],known:{},evidence:[],references:[],confidence:'中',next:''}
const view={demo:false,state:{revision:9,matters:[summary],profiles:[],versions:[version],reflections:[],experiments:[]},scenarios}
window.writes=[]
window.cursors=[]
const encode=event=>new TextEncoder().encode('id: '+event.seq+'\nevent: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n')
const api=createRemoteClient({fetch:async(url,init)=>{
  if(url.endsWith('/me/export')) return Response.json({format:'PrismAgent.export',schemaVersion:1,versions:[version]})
  if(url.endsWith('/workspace')){
    const state=sessionStorage.getItem('test.workspace.cleared') ? {...view.state,matters:[],versions:[],revision:0} : view.state
    return Response.json({ok:true,data:{...view,state}})
  }
  if(url.endsWith('/session')) return Response.json({ok:true,data:{}})
  if(url.endsWith('/commands')){
    const write=JSON.parse(init.body)
    window.writes.push(write)
    if(write.command.type==='profileClear'){
      sessionStorage.setItem('test.workspace.cleared','yes')
      return Response.json({ok:true,data:{cleared:true,deleting:true}})
    }
    return Response.json({ok:true,data:{}})
  }
  const body=new ReadableStream({start(controller){
    if (!url.includes('/matters/m/events')) return
    window.cursors.push([url,init.headers['last-event-id'] ?? null])
    if (window.cursors.length===1) {
      controller.enqueue(encode({type:'snapshot',seq:3,matter}))
      window.emitConflict=()=>controller.enqueue(encode({type:'text',seq:4,message:'a',offset:0,chunk:'丙'}))
    } else {
      controller.enqueue(encode({type:'snapshot',seq:5,matter:{...matter,seq:5,
        messages:[{...matter.messages[0],done:true,text:'校正后的正文'}]}}))
    }
  }})
  return new Response(body,{headers:{'content-type':'text/event-stream'}})
}})
createRoot(document.body.appendChild(document.createElement('div'))).render(<App api={api}/>)
