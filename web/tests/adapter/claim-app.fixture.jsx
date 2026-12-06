import React from 'react'
import {createRoot} from 'react-dom/client'
import {App} from '../../src/App'
import {localClient} from '../../src/api/local'
import {createRemoteClient} from '../../src/api/remote'

await localClient.execute({type:'start', scenario:'research', topic:'打开时的主张'}, null)
const view = await localClient.read()
const {seen, versionCount, ...snapshot} = view.state.matters[0]
const matter = {...snapshot, id:'m', seq:51, topicRevision:7, modelMode:'replay'}
view.state.matters = [{id:'m', topic:matter.topic, draft:true, updated:matter.updated, scenario:matter.scenario}]
view.demo = false
window.subscriptions = []
const api = createRemoteClient({fetch: async (url, init) => {
  if (url.endsWith('/workspace')) return Response.json({ok:true,data:view})
  if (url.endsWith('/workspace/events')) return new Response(new ReadableStream(), {headers:{'content-type':'text/event-stream'}})
  if (!url.includes('/matters/m/events')) return fetch(url, init)
  window.subscriptions.push([url,init.headers['last-event-id'] ?? null])
  const body = new ReadableStream({start(controller) {
    const emit = event => controller.enqueue(new TextEncoder().encode(
      'id: '+event.seq+'\nevent: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n'))
    if (window.subscriptions.length === 1) {
      emit({type:'snapshot',seq:51,matter})
      window.patchClaim = () => emit({type:'patch',seq:52,set:{topic:'编辑期间的主张',topicRevision:8,
        known:{topic:'编辑期间的主张',limit:'已收到新补丁'}}})
    } else {
      emit({type:'snapshot',seq:61,matter:{...matter, seq:61, topicRevision:12, topic:'刷新后的主张',known:{topic:'刷新后的主张'}}})
    }
  }})
  return new Response(body, {headers:{'content-type':'text/event-stream'}})
}})
createRoot(document.body.appendChild(document.createElement('div'))).render(<App api={api}/>)
