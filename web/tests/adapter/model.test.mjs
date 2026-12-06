import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import { createRemoteClient } from '../../src/api/remote.ts'
import { frame, streamOf } from './sse-vectors.mjs'

const flush = () => new Promise(resolve => setImmediate(resolve))
const never = () => new Promise(() => {})
const ok = data => Response.json({ok:true, data, traceId:'fixture'})
const fail = status => Response.json({ok:false,error:{code:'fixture',message:'fixture',details:{retryAfterMs:2}},traceId:'fixture'}, {status})
const sse = chunks => new Response(streamOf(chunks), {headers:{'content-type':'text/event-stream'}})
function generator(seed) {
  let x = seed >>> 0
  return n => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return Math.floor(x / 0x100000000 * n) }
}
function clock() {
  let now = 0
  const jobs = new Set()
  return {
    jobs, now: () => now,
    schedule(ms, fire) { const job = { at: now + ms, fire }; jobs.add(job); return () => jobs.delete(job) },
    advance(ms) {
      now += ms
      for (const job of [...jobs]) if (job.at <= now && jobs.delete(job)) job.fire()
    },
  }
}
function snapshot(matterId, topic, seq) {
  return { id:matterId, seq, topic, topicRevision:seq+1, modelMode:'live', scenario:'career', updated:0, draft:true, known:{}, profiles:[], dialogue:[],
    messages:[], allowance:0, loss:'', clues:[], cursor:0, generating:false, status:'', routes:[], conditions:[],
    facts:{}, labReady:false, values:{}, metrics:{}, reasons:[], pins:[], corrections:[], audit:[], references:[],
    returnFromLab:false, boardCarry:[] }
}

// The oracle stores state at each sequence, independently from the client's cursor and reducer.
async function trajectory(seed) {
  const rand = generator(seed), time = clock()
  const sessions = new Map(), logs = new Map(), history = new Map(), ledger = new Map(), writeCalls = new Map()
  const matterId = 'm' + rand(2)
  let user = 0, serial = 0, expired = false, visible = true, pause = false, stopped = false
  let fault, sessionFault, writeFault, view, inFlight, consumerError, subscription, iterator
  let stopBase = 0, gets = 0, callbackCount = 0, callbackFault, workspaceStop, workspaceRevision = 0
  let notificationRead = -1, callbacksEnabled = false
  const stops = [], writes = [], checks = []
  const listeners = new Set()
  function log(vis = user, id = matterId) {
    const key = vis + '/' + id
    if (!logs.has(key)) {
      const topic = vis + ':initial:' + id
      logs.set(key, { rows:[topic], floor:0, deleted:false })
      history.set(topic,{vis,seq:0})
    }
    return logs.get(key)
  }
  function append(store, vis) {
    const topic = vis + ':选择🚀:' + ++serial
    history.set(topic,{vis,seq:store.rows.length})
    store.rows.push(topic)
  }
  function bodyFor(store, since, injection) {
    const high = store.rows.length - 1
    const at = (seq,type) => type === 'snapshot' ? {type,seq,matter:snapshot(matterId,store.rows[seq],seq)}
      : { type,seq,set:{topic:store.rows[seq],known:{topic:store.rows[seq]},topicRevision:seq+1} }
    let events = since === null || since > high || since < store.floor ? [at(high,'snapshot')]
      : store.rows.slice(since+1).map((_,i) => at(since+1+i,'patch'))
    const seq = (since ?? high) + 1
    if (injection === 'gone') {
      store.deleted = true
      events.push({type:'gone',seq:high+1})
    }
    const corrupt = {
      duplicate: {type:'patch',seq:since ?? -1,set:{}}, gap:{type:'patch',seq:seq+1,set:{}},
      unsafe:{type:'patch',seq:Number.MAX_SAFE_INTEGER+1,set:{}}, missing:{type:'patch',seq},
      badRoute:{type:'patch',seq,set:{routes:[{}]}}, missingMode:{type:'snapshot',seq,matter:{...snapshot(matterId,'invalid',seq),modelMode:undefined}},
      requiredNull:{type:'patch',seq,set:{messages:null}},
      offset:{type:'text',seq,message:'id',offset:-1,chunk:'x'}, idle:{type:'idle',seq},
    }
    if (corrupt[injection]) events = [corrupt[injection]]
    if (injection === 'afterGone') events = [{type:'gone',seq}, {type:'patch',seq:seq+1,set:{}}]
    const parts = events.map(e => frame(e))
    parts.unshift(Buffer.from(': ping\r\n\r\n'))
    if (injection === 'json') parts.push(Buffer.from('id: 1\nevent: patch\ndata: {\n\n'))
    let bytes = Buffer.concat(parts)
    if (injection === 'cut') bytes = bytes.subarray(0,rand(bytes.length+1))
    const split = rand(bytes.length+1)
    return sse([bytes.subarray(0,split),bytes.subarray(split)])
  }
  const observed = (key,v) => checks.push([key,v])
  const config = {
    ...time, newRequestId:()=>'r'+ ++serial, backoff:n=>Math.min(16,2**n), commandRetries:2, maxAuthRenewals:2,
    idleCloseMs:100, idleCloseToleranceMs:0, sessionTimeoutMs:9, requestTimeoutMs:9, connectTimeoutMs:9, streamReadTimeoutMs:40,
    whenVisible: signal => {
      if (visible) return Promise.resolve()
      return new Promise(resolve => {
        const show = () => { listeners.delete(show); signal.removeEventListener('abort',show); resolve() }
        listeners.add(show); signal.addEventListener('abort',show,{once:true})
      })
    },
    onStop: (r, channel) => { if (channel === 'matter') stops.push(r.kind); else workspaceStop = r.kind },
    fetch: async (path, init) => {
      observed('same-origin',init.credentials === 'same-origin')
      if (path.endsWith('/session')) {
        const problem = sessionFault; sessionFault = undefined
        if (problem === 'timeout') return never()
        if (problem === '503') return fail(503)
        if (!user || expired) user++
        expired = false
        sessions.set(user,(sessions.get(user) ?? 0)+1)
        return ok({ visitor:user })
      }
      if (expired && !init.body) return fail(401)
      if (path.includes('/workspace/events')) {
        const since = new URL(path,'http://fixture').searchParams.get('since')
        const start = since === null ? workspaceRevision-1 : Number(since)
        return sse(Array.from({length:workspaceRevision-start}, (_,i)=>frame({type:'workspace',seq:start+1+i,changed:['matters']})))
      }
      if (path.includes('/events')) {
        gets++
        const query = new URL(path,'http://fixture').searchParams.get('since')
        observed('since header',query === (init.headers['last-event-id'] ?? null))
        const store = log()
        if (store.deleted) return fail(404)
        const injection = fault; fault = undefined
        if (injection === 'headers') return never()
        if (injection === 'body') return new Response(new ReadableStream({pull:never}),{headers:{'content-type':'text/event-stream'}})
        if (injection === '502') return new Response('bad gateway',{status:502})
        if (injection === '429') return fail(429)
        if (injection === 'html') return new Response('waiting')
        return bodyFor(store,query === null ? null : Number(query),injection)
      }
      if (path.endsWith('/workspace')) return ok({state:{visitor:user,revision:workspaceRevision}})
      const {requestId, command} = JSON.parse(init.body)
      const key = user + '/' + path + '/' + requestId
      const attempts = writeCalls.get(command.topic) ?? []
      attempts.push({key,requestId}); writeCalls.set(command.topic,attempts)
      if (expired) return fail(401)
      const problem = writeFault; writeFault = undefined
      if (problem === 'lost') throw Error('request lost')
      if (problem === '404' || problem === '422') return fail(Number(problem))
      if (ledger.has(key)) return ok(ledger.get(key))
      if (problem === '400' || problem === '409') return fail(Number(problem))
      const receipt = {created: String(user), revision:++workspaceRevision}
      ledger.set(key,receipt)
      if (problem === 'committed') throw Error('reply lost')
      if (problem === 'late') {
        return new Promise(resolve => time.schedule(5,()=>resolve(ok(receipt))))
      }
      return ok(receipt)
    },
  }
  const client = createRemoteClient(config)
  function start() {
    stopBase = stops.length; stopped = false; view = undefined
    subscription = new AbortController()
    iterator = client.watch(matterId,undefined,subscription.signal)[Symbol.asyncIterator]()
    take()
  }
  function take() {
    if (inFlight || stopped || subscription.signal.aborted) return
    inFlight = iterator.next().then(({done,value}) => {
      if (done) { assert.equal(stops.length-stopBase, subscription.signal.aborted ? 0 : 1); stopped = true; return }
      assert.equal(subscription.signal.aborted,false)
      if (value.type === 'gone') { assert.equal(stops.at(-1),'gone'); stopped = true; return }
      if (value.type !== 'snapshot') assert.equal(value.seq,view?.seq+1,'I1 incremental sequence')
      const topic = value.type === 'snapshot' ? value.matter.topic : value.set.topic
      assert.ok(history.has(topic), 'I2 only validated events are delivered')
      const record = history.get(topic)
      assert.equal(record.vis,user,'I4 current visitor')
      assert.equal(record.seq,value.seq,'I2 historical projection')
      view = { topic,seq:value.seq }
    }, () => { assert.equal(stops.length-stopBase,1,'I8 stop reason'); stopped = true })
      .catch(e=>{consumerError=e}).finally(()=>{inFlight=undefined})
  }
  function send(execute) {
    const topic = 'call-'+ ++serial
    const command = { type:'start',topic }
    const job = execute ? client.execute(command,null) : client.send(command,null)
    writes.push(job.then(data => {
      const calls = writeCalls.get(topic)
      const accepted = ledger.get(calls.at(-1).key)
      assert.equal(Number(accepted.created),user,'I4 receipt')
      if (execute) assert.equal(data.state.visitor,user,'I4 readback')
      else assert.deepEqual(data,accepted,'I6 receipt')
    }, error => {
      const calls = writeCalls.get(topic) ?? []
      const records = calls.filter(c => ledger.has(c.key))
      if (error.name === 'WriteOutcomeUnknownError') assert.ok(calls.some(c=>c.requestId===error.requestId),'I6 unknown')
      else if (error.name === 'ReadAfterWriteError') assert.deepEqual(error.receipt,ledger.get(records[0].key))
      else if (calls.length) { assert.ok([400,409].includes(error.status)); assert.equal(records.length,0) }
    }).then(()=> {
      const calls = writeCalls.get(topic) ?? []
      assert.ok(calls.length<=3,'I7 write attempts')
      assert.ok(new Set(calls.map(c=>c.requestId)).size<=1)
      assert.ok(new Set(calls.filter(c=>ledger.has(c.key)).map(c=>c.key)).size<=1,'I6 one effect')
    }).catch(e=>{consumerError=e}))
  }
  const faults = ['duplicate','gap','unsafe','missing','badRoute','missingMode','requiredNull','offset','idle','afterGone','json','headers','body','502','429','html','cut']
  const writeFaults = ['lost','committed','late','400','409','404','422']
  if (seed === 1) {
    // Another tab opens a session under the same cookie while an accepted command is in flight.
    writeFault='late'; send(true); await flush()
    expired=true; await createRemoteClient(config).read()
    time.advance(5); await flush(); await Promise.all(writes)
    if (consumerError) throw consumerError
  }
  start()
  callbacksEnabled = true
  const unsubscribe = client.subscribe(async () => {
    observed('I5 callback after cancel',callbacksEnabled)
    callbackCount++
    const at = workspaceRevision
    const problem = callbackFault; callbackFault = undefined
    if (problem === 'throw') throw Error('read failed')
    if (problem === 'hang') await never()
    notificationRead = at
  })
  for (let step=0; step<200; step++) {
    switch (rand(18)) {
      case 0: case 1: case 2: append(log(),user); break
      case 3: log().floor = log().rows.length-1; break
      case 4: {
        const store = log()
        store.rows.length = 1+rand(store.rows.length)
        store.floor = store.rows.length-1
        break
      }
      case 5: fault = faults[rand(faults.length)]; break
      case 6: expired = true; break
      case 7: sessionFault = rand(2) ? 'timeout' : '503'; break
      case 8: case 9: writeFault = writeFaults[rand(writeFaults.length)]; send(Boolean(rand(2))); break
      case 10: visible = !visible; if (visible) for (const f of [...listeners]) f(); break
      case 11: pause = !pause; break
      case 12: {
        subscription.abort()
        const before = gets
        await iterator.return()
        await flush()
        assert.equal(gets,before,'I5 cancelled stream')
        if (consumerError) throw consumerError
        start()
        break
      }
      case 13: if (step>185) fault='gone'; break
      case 14: callbackFault = 'throw'; break
      case 15: workspaceRevision++; break
      case 16: append(log(user,'other'),user); break
    }
    if (!pause) take()
    const before = gets
    time.advance(1+rand(4))
    await flush()
    assert.ok(gets-before<=2,'I7 requests per external event')
    if (consumerError) throw consumerError
  }
  fault=sessionFault=writeFault=callbackFault=undefined; visible=true; expired=false
  for (const f of [...listeners]) f()
  // Advance the floor past the previous branch after restore, as an authoritative server snapshot barrier.
  if (!log().deleted) {
    const previousHigh = Math.max(...[...history.values()].filter(r=>r.vis===user).map(r=>r.seq))
    while (log().rows.length-1 <= previousHigh) append(log(),user)
    log().floor=log().rows.length-1
  }
  workspaceRevision++
  for (let n=0;n<60;n++) { take(); time.advance(20); await flush() }
  if (!stopped) {
    assert.equal(view?.seq,log().rows.length-1,'I3 high water')
    assert.equal(view?.topic,log().rows.at(-1),'I3 final state')
  } else assert.ok(stops.length)
  if (!workspaceStop) assert.equal(notificationRead,workspaceRevision,'I1 workspace converged')
  callbacksEnabled=false
  unsubscribe(); subscription.abort(); await iterator.return(); await flush()
  await Promise.all(writes)
  if (consumerError) throw consumerError
  assert.equal(time.jobs.size,0,'I5 pending clocks')
  assert.equal(listeners.size,0,'I5 pending visibility listeners')
  assert.ok(callbackCount || workspaceStop)
  for (const [name,valid] of checks) assert.ok(valid,name)
}

const replay = process.env.PRISM_ADAPTER_SEED
const extra = replay === undefined ? randomBytes(4).readUInt32LE() : Number(replay)
const seeds = replay === undefined ? [...Array.from({length:300},(_,i)=>i+1),extra] : [extra]
console.log('AT10 seeds:', replay === undefined ? '1..300 +' : 'replay', extra)
for (let i=0;i<seeds.length;i+=25) {
  const group = seeds.slice(i,i+25)
  test('randomized client/server traces '+group[0]+'…'+group.at(-1), async () => {
    for (const seed of group) try { await trajectory(seed) } catch (error) {
      throw new Error('Replay with PRISM_ADAPTER_SEED='+seed,{cause:error})
    }
  })
}

test('frozen clock: idle EOF, resume on operation, cancellation during shared session / callback', async () => {
  for (const phase of ['session','callback','idle']) {
    const time = clock()
    let calls = 0, callbacks = 0, stops = 0, stream
    const client = createRemoteClient({ ...time, idleCloseToleranceMs:0, idleCloseMs:300_000, streamReadTimeoutMs:400_000,
      onStop:()=>{stops++}, fetch:async path=>{
        calls++
        if (path.endsWith('/session')) return phase === 'session' ? never() : ok({})
        if (path.endsWith('/workspace')) return ok({state:{}})
        return new Response(new ReadableStream({start(c){stream=c}}),{headers:{'content-type':'text/event-stream'}})
      } })
    const cancel = client.subscribe(()=>{ callbacks++; if (phase==='callback') return never() })
    await flush()
    if (phase==='idle') {
      time.advance(300_000); stream.close(); await flush()
      const before=calls
      time.advance(1_000_000); await flush()
      assert.equal(calls,before)
      await client.read(); await flush()
      assert.equal(calls,before+2)
    }
    const before=[calls,callbacks]
    cancel(); await flush()
    assert.deepEqual([calls,callbacks],before)
    assert.equal(time.jobs.size,0)
    assert.equal(stops,0)
  }
})

test('topic revisions are positive integers; a topic change must carry its own revision', async () => {
  for (const type of ['snapshot','patch']) for (const invalid of [undefined,null,'2',0,-1,1.5,Number.MAX_SAFE_INTEGER+1]) {
    const urls = []
    const base = snapshot('m','旧主张',31)
    const bad = type === 'snapshot'
      ? {type,seq:31,matter:{...base,topicRevision:invalid}}
      : {type,seq:32,set:{topic:'新主张',known:{topic:'新主张'},topicRevision:invalid}}
    const client = createRemoteClient({sleep:async()=>{}, fetch:async (url,init) => {
      if (url.endsWith('/session')) return ok({})
      urls.push([url,init.headers['last-event-id']])
      return urls.length === 1 ? sse([frame(bad)]) : fail(404)
    }})
    const events = []
    for await (const e of client.watch('m',type === 'snapshot'?undefined:31,new AbortController().signal)) events.push(e)
    assert.deepEqual(events.map(e=>e.type),['gone'],type+' '+invalid)
    assert.deepEqual(urls[1],['/api/matters/m/events',undefined])
  }
})

async function assertBadFrameResubscribes(valid, bad) {
  const attempts = []
  const client = createRemoteClient({sleep:async()=>{}, fetch:async (url,init) => {
    if (url.endsWith('/session')) return ok({})
    attempts.push([url,init.headers['last-event-id']])
    return attempts.length === 1 ? sse([frame(valid),frame(bad)]) : fail(404)
  }})
  const delivered = []
  for await (const event of client.watch('m',30,new AbortController().signal))
    if (event.type !== 'gone') delivered.push(event)
  assert.deepEqual(delivered,[valid])
  assert.deepEqual(attempts,[['/api/matters/m/events?since=30','30'],['/api/matters/m/events',undefined]])
}

test('incomplete claim patches discard the frame and both resume cursors', async () => {
  const claim = {topic:'新主张',known:{topic:'新主张'},topicRevision:2}
  const valid = {type:'patch',seq:31,set:claim}
  for (const keys of [['topic'],['topicRevision'],['topic','topicRevision'],['topic','known'],['topicRevision','known']]) {
    const set = Object.fromEntries(keys.map(key => [key,claim[key]]))
    await assertBadFrameResubscribes(valid,{type:'patch',seq:32,set})
  }
})

test('live conditions and facts require positive safe revisions in snapshots and patches', async () => {
  const row = {id:'c',label:'时段',values:['课前','课后'],verified:0}
  // A setup row is a draft; the live row must have its own revision.
  const valid = {type:'patch',seq:31,set:{conditions:[{...row,revision:1}],facts:{c:{...row,revision:2}},setup:{routes:[],conditions:[row]}}}
  for (const type of ['snapshot','patch']) for (const key of ['facts','conditions']) {
    for (const revision of [undefined,null,0,-1,1.25,'2',Number.MAX_SAFE_INTEGER+1]) {
      const badRow = {...row,revision}
      const set = {[key]:key === 'facts' ? {c:badRow} : [badRow]}
      const bad = type === 'snapshot' ? {type,seq:32,matter:{...snapshot('m','事项',32),...set}} : {type,seq:32,set}
      await assertBadFrameResubscribes(valid,bad)
    }
  }
})

test('ordinary checklist-only patches are delivered and resume from their sequence', async () => {
  const valid = {type:'patch',seq:31,set:{known:{limit:'八周'}}}
  const attempts = []
  const client = createRemoteClient({sleep:async()=>{},fetch:async (url,init) => {
    if (url.endsWith('/session')) return ok({})
    attempts.push([url,init.headers['last-event-id']])
    return attempts.length === 1 ? sse([frame(valid)]) : fail(404)
  }})
  const events = []
  for await (const e of client.watch('m',30,new AbortController().signal)) events.push(e)
  assert.deepEqual(events[0],valid)
  assert.deepEqual(attempts[1],['/api/matters/m/events?since=31','31'])
})
