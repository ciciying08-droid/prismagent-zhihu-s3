// Local P4 probe. Never import this from the production Worker.
import { DurableObject } from 'cloudflare:workers'
import { Lifecycle } from 'agents/lifecycle'
import { PiHarness } from 'agents/harness/pi'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { Harness, createRegistry } from '@earendil-works/pi-durable'
import { openDurableObjectSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/cloudflare'
import { createModels } from '@earendil-works/pi-ai/models'
import { deepseekProvider } from '@earendil-works/pi-ai/providers/deepseek'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream'

const provider = deepseekProvider()
const model = provider.getModels().find(model => model.id === 'deepseek-flash')
const maxAttempts = 2 // 04 §1.7, per A3 batch
const chunks = ['模拟第一段。', '模拟第二段。']
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const named = (ns, name) => ns.get(ns.idFromName(name), { locationHint: 'apac' })
const json = data => Response.json(data, { headers: { 'Cache-Control': 'no-store' } })

// Independent counter survives abort/purge of either test object. No real budget or pricing here.
export class MetricsDO extends DurableObject {
  #kv = this.ctx.storage.kv
  count(runId) { return this.#kv.get(`run:${runId}`) ?? { permitted: 0, requests: 0, firstRequestPermitted: null } }
  snapshot() { return Object.fromEntries(this.#kv.list({ prefix: 'run:' })) }
  register(runId) {
    const key = `run:${runId}`
    if (!this.#kv.get(key)) this.#kv.put(key, this.count(runId))
  }
  sealed(runId) { return this.#kv.get(`sealed:${runId}`) === true }
  seal(runId) { this.#kv.put(`sealed:${runId}`, true) }
  budget(open) { this.#kv.put('budgetOpen', open) }
  permit(runId) {
    const row = this.count(runId)
    if (this.sealed(runId) || row.permitted || this.#kv.get('budgetOpen') === false) return false
    this.#kv.put(`run:${runId}`, { ...row, permitted: 1 })
    return true
  }
  record(runId) {
    const row = this.count(runId)
    this.#kv.put(`run:${runId}`, { ...row, requests: row.requests + 1,
      firstRequestPermitted: row.requests === 0 ? row.permitted === 1 : row.firstRequestPermitted })
  }
  release(runId) { this.#kv.put(`released:${runId}`, true); return true }
  released(runId) { return this.#kv.get(`released:${runId}`) === true }
}

async function waitForRelease(runId, ledger, signal, timeout = 12_000) {
  const deadline = Date.now() + timeout
  while (!await ledger.released(runId)) {
    if (signal?.aborted || Date.now() >= deadline) throw Error('fake_gate_closed')
    await sleep(15)
  }
}

async function fakeResponse(spec, ledger, signal, checkpoint) {
  await ledger.record(spec.runId)
  await checkpoint('after-receipt')
  const encoder = new TextEncoder()
  const output = chunks.slice(spec.offset)
  if (spec.shortOutput) output.pop()
  if (spec.invalidOutput) output[output.length - 1] = '不匹配。'
  const packets = output.map(content => ({ choices: [{ index: 0, delta: { content }, finish_reason: null }] }))
  packets.push({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
  const usageIndex = packets.length
  if (spec.wireUsage !== 'absent') {
    const usage = spec.wireUsage === 'zero' ? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
      : { prompt_tokens: 80, completion_tokens: 12, total_tokens: 92 }
    if (spec.wireUsage === 'components' || spec.wireUsage === 'partial') delete usage.total_tokens
    if (spec.wireUsage === 'partial') delete usage.completion_tokens
    packets.push({ choices: [], usage })
  }
  let at = 0
  return new Response(new ReadableStream({
    async pull(controller) {
      if (spec.gate && at === (spec.offset === 0 ? 1 : 0)) {
        await waitForRelease(spec.runId, ledger, signal)
      }
      if (at === usageIndex) {
        await checkpoint('before-usage')
        if (spec.cut === 'before-usage') throw Error('fake_disconnect_before_usage')
      }
      if (at === packets.length) {
        await checkpoint('before-done')
        if (spec.cut === 'before-done') throw Error('fake_disconnect_before_done')
        controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        controller.close()
      } else {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id: 'fake', model: model.id,
          object: 'chat.completion.chunk', created: 1, ...packets[at++] })}\n\n`))
      }
    },
  }, { highWaterMark: 0 }), { headers: { 'Content-Type': 'text/event-stream' } })
}

class PiProbe extends DurableObject {
  #boot = crypto.randomUUID()
  #kv = this.ctx.storage.kv
  #active
  #observationGate
  #pi = new PiHarness({
    defaults: { model, thinkingLevel: 'off' },
    harness: ({ storage, context, onWake }) => Harness.open(storage, {
      models: this.#models(), registry: createRegistry(), onWake,
      settings: { retry: { maxRetries: 0 }, progress: { persistWithinMs: 0 } },
    }, context),
  })
  #lifecycle = new Lifecycle(this).use(this.#pi)

  get boot() { return this.#boot }
  alarm() { return this.#lifecycle.alarm() }
  crash() { this.ctx.abort('p4_fixture_requested_abort') }
  ledger() { return named(this.env.METRICS, 'p4-ledger') }

  #models() {
    const models = createModels()
    models.setProvider(provider)
    const original = models.streamSimple.bind(models)
    models.streamSimple = (model, context, options) => {
      const spec = this.#kv.get('probe.job')
      if (!spec) throw Error('missing_fixture_job')
      const ledger = this.ledger()
      const stream = createAssistantMessageEventStream()
      const raw = original(model, context, { ...options, apiKey: 'p4-fake', maxTokens: 160,
        onPayload: payload => ({ ...payload, thinking: { type: 'disabled' }, stream_options: { include_usage: true } }),
        // The adapter's final message also has counters when the provider omitted usage.
        // Record the provider receipt while consuming its frame, before reading the next one.
        onProviderStreamEvent: async (chunk, model) => {
          const usage = chunk?.usage ?? chunk?.choices?.[0]?.usage
          const count = value => Number.isSafeInteger(value) && value >= 0
          const total = usage?.total_tokens ?? (count(usage?.prompt_tokens) && count(usage?.completion_tokens)
            ? usage.prompt_tokens + usage.completion_tokens : undefined)
          if (count(total)) {
            this.#kv.put('probe.usage', total)
          }
          await options.onProviderStreamEvent?.(chunk, model)
        },
        // This is the sole HTTP transport for the adapter. No network request to DeepSeek.
        fetch: async () => {
          if (spec.holdSend) await waitForRelease(spec.runId, ledger, options.signal)
          if (!await ledger.permit(spec.runId)) throw Error('fixture_no_permit')
          await this.#checkpoint(spec, 'after-permit')
          return fakeResponse(spec, ledger, options.signal, phase => this.#checkpoint(spec, phase))
        },
      })
      void (async () => {
        try {
          for await (const event of raw) {
            if (event.type === 'text_delta' && event.delta) {
              this.#kv.put('probe.fragments', [...(this.#kv.get('probe.fragments') ?? []), event.delta])
            }
            if (event.type === 'done') await this.#checkpoint(spec, 'after-done')
            stream.push(event)
          }
          stream.end(await raw.result())
        } catch {
          const error = { role: 'assistant', api: model.api, provider: model.provider, model: model.id,
            content: [], stopReason: 'error', errorMessage: 'p4_stream_error', timestamp: Date.now(),
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }
          stream.push({ type: 'error', reason: 'error', error })
          stream.end(error)
        }
      })()
      return stream
    }
    return models
  }

  async start(spec) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const prior = this.#kv.get('probe.job')
      if (prior && prior.runId !== spec.runId) throw Error('fixture_run_mismatch')
      if (prior || await this.ledger().sealed(spec.runId)) return { accepted: false, boot: this.boot }
      await this.ledger().register(spec.runId)
      if (spec.holdAdmission) await waitForRelease(spec.runId + '-admission', this.ledger(), undefined, spec.admissionTimeout)
      this.#kv.put('probe.job', { ...spec, boot: this.boot })
      this.#active = this.#drive(spec).catch(() => this.#saveResult(spec))
        .finally(() => { this.#active = undefined })
      this.ctx.waitUntil(this.#active)
      return { accepted: true, boot: this.boot }
    })
  }

  #saveResult(spec) {
    const fragments = this.#kv.get('probe.fragments') ?? []
    const expected = chunks.slice(spec.offset)
    const outputMatches = expected.length > 0 && fragments.length === expected.length &&
      fragments.every((text, index) => text === expected[index])
    this.#kv.put('probe.result', { status: outputMatches ? 'done' : 'failed', outputMatches })
  }

  async #checkpoint(spec, phase) {
    if (spec.checkpoint !== phase) return
    this.#kv.put('probe.checkpoint', phase)
    await waitForRelease(spec.runId, this.ledger())
  }

  async #drive(spec) {
    await this.#lifecycle.start()
    await this.#checkpoint(spec, 'before-submit')
    await this.#pi.submit(`本地 P4 夹具；从已持久化序号 ${spec.offset} 继续。`, { operationId: spec.runId })
    await this.#pi.wait(spec.runId)
    await this.#checkpoint(spec, 'after-commit')
    this.#saveResult(spec)
  }

  async execute(spec) {
    const admission = await this.start(spec)
    if (!admission.accepted) return admission
    await this.#active
    const { status, outputMatches, usage } = this.observe(0)
    return { status, outputMatches, usage }
  }

  async readPiSubmission() {
    const job = this.#kv.get('probe.job')
    await this.#lifecycle.start()
    return this.#pi.wait(job.runId, { signal: AbortSignal.timeout(5_000) })
  }

  async #recover(job) {
    const value = await this.readPiSubmission()
    if (value.status === 'unanswered' && value.reason === 'interrupted') return
    this.#saveResult(job)
  }

  cursors() { return this.#kv.get('probe.cursors') ?? [] }

  observe(cursor) {
    this.#kv.put('probe.cursors', [...this.cursors(), cursor])
    const job = this.#kv.get('probe.job')
    const result = this.#kv.get('probe.result')
    return { boot: this.boot, status: result?.status ?? (!job || job.boot !== this.boot ? 'uncertain' : 'running'),
      outputMatches: result?.outputMatches ?? false, usage: this.#kv.get('probe.usage'),
      fragments: (this.#kv.get('probe.fragments') ?? []).slice(cursor).map((text, i) => ({ ordinal: job.offset + cursor + i + 1, text })),
    }
  }

  holdObservations(count) {
    this.#observationGate = count > 0 ? { remaining: count } : undefined
  }

  async observeForMatter(cursor, runId) {
    const job = this.#kv.get('probe.job')
    if (job && job.boot !== this.boot && !this.#kv.get('probe.result')) {
      await this.ctx.blockConcurrencyWhile(() => this.#recover(job))
    }
    const snapshot = this.observe(cursor)
    if (!job && await this.ledger().sealed(runId)) snapshot.status = 'sealed'
    const gate = this.#observationGate
    if (!gate?.remaining) return snapshot
    gate.remaining--
    const deadline = Date.now() + 12_000
    while (this.#observationGate === gate) {
      if (Date.now() >= deadline) throw Error('fixture_observe_timeout')
      await sleep(10)
    }
    return snapshot
  }

  async audit(entryId = null) {
    const storage = await openDurableObjectSqliteStorage(this.ctx.storage, { prefix: 'pi_' })
    try {
      const conversation = await storage.conversation(1, BACKGROUND_CONTEXT)
      const history = conversation
        ? (await storage.scanEntries({ conversationId: 1, order: 'ascending' }, 100, undefined, BACKGROUND_CONTEXT)).items : []
      const job = this.#kv.get('probe.job')
      const submission = job && await storage.submissionByRequest(1, job.runId, BACKGROUND_CONTEXT)
      return { submission: submission?.status, id: this.ctx.id.toString(), boot: this.boot, conversation: !!conversation, history: history.length,
        entryId: history.at(-1)?.id ?? null, oldEntryReadable: entryId === null ? null : !!await storage.entry(entryId, BACKGROUND_CONTEXT),
        hasJob: this.#kv.get('probe.job') !== undefined, hasResult: this.#kv.get('probe.result') !== undefined,
        hasUsage: this.#kv.get('probe.usage') !== undefined, checkpoint: this.#kv.get('probe.checkpoint'),
        fragments: (this.#kv.get('probe.fragments') ?? []).length,
        alarm: (await this.ctx.storage.getAlarm()) !== null,
      }
    } finally { await storage.close(BACKGROUND_CONTEXT) }
  }

  async purge(entryId, runId) {
    return this.ctx.blockConcurrencyWhile(async () => {
      if (this.#active) return null
      const job = this.#kv.get('probe.job')
      if (job) {
        if (!this.#kv.get('probe.result')) await this.#recover(job)
        if (job.owner) {
          const owner = this.env.MATTERS.get(this.env.MATTERS.idFromString(job.owner))
          await owner.persistProgress(job.runId, this.observe(0))
        }
      }
      // A purge delivered before start must also close admission for this named run.
      await this.ledger().seal(runId)
      await this.#lifecycle.disableAlarms()
      await this.#lifecycle.dispose()
      await this.ctx.storage.deleteAll()
      return this.audit(entryId)
    })
  }
}

export class PiRunDO extends PiProbe {}
export class VisitorDO extends DurableObject {}

export class MatterDO extends PiProbe {
  #kv = this.ctx.storage.kv
  #run(runId) { return named(this.env.PI_RUNS, runId) }

  #save(job) {
    this.#kv.put('matter.job', { ...job, version: (job.version ?? 0) + 1 })
  }

  // Storage shape left by the previous fixture after purging a fully streamed run.
  restoreLegacyFull(runId) {
    if (this.#kv.get('matter.job')) throw Error('fixture_already_started')
    this.#save({ runId, status:'uncertain', offset:0, attempts:1,
      saved:chunks.map((text, i) => ({ text, ordinal:i + 1 })) })
  }

  async begin(spec) {
    if (this.#kv.get('matter.job')) throw Error('fixture_already_started')
    this.#save({ runId: spec.runId, status: 'running', offset: 0, saved: [], attempts: 1, holdReplacement: spec.holdReplacement ?? false })
    const admission = await this.#run(spec.runId).start({ ...spec, owner: this.ctx.id.toString() })
    if (!admission.accepted) await this.read()
    return admission
  }

  // The caller only asks for a retry. MatterDO checks the gap, allocates the new runId and returns it.
  async retry(checkpoint) {
    let prior = this.#kv.get('matter.job')
    if (prior?.status === 'running' || (prior?.status === 'uncertain' && prior.saved.length >= chunks.length)) {
      // A retry can arrive before the first post-eviction read.
      await this.read()
      prior = this.#kv.get('matter.job')
    }
    if (prior?.status !== 'uncertain') throw Error('fixture_invalid_retry')
    // The old Pi serializes this handoff with start/execute, delivers its latest
    // durable progress to Matter, then seals admission. Repeating it after an
    // eviction is safe, including when the first admission never wrote a job.
    const oldRun = prior.runId
    const closed = await this.#run(oldRun).purge(null, oldRun)
    prior = this.#kv.get('matter.job')
    if (!closed || prior.runId !== oldRun || prior.status !== 'uncertain') throw Error('fixture_invalid_retry')
    if (prior.attempts >= maxAttempts) {
      return { accepted: false, status: prior.status, attempts: prior.attempts, cursor: prior.saved.length }
    }
    if (checkpoint === 'after-seal') this.crash()
    const runId = `replacement-${crypto.randomUUID()}`
    const offset = prior.saved.length
    const job = { ...prior, status: 'running', runId, offset, attempts: prior.attempts + 1, pendingStart: true }
    this.#save(job)
    if (checkpoint === 'before-replacement-start') {
      await this.ctx.storage.sync()
      this.crash()
    }
    return { runId, ...await this.#startReplacement(job, checkpoint) }
  }

  async #startReplacement(job, checkpoint) {
    const admission = await this.#run(job.runId).start({ runId: job.runId, owner: this.ctx.id.toString(),
      gate: job.holdReplacement, offset: job.offset })
    if (checkpoint === 'after-replacement-admission') this.crash()
    const current = this.#kv.get('matter.job')
    if (current.runId === job.runId && current.pendingStart) this.#save({ ...current, pendingStart: false })
    return admission
  }

  #apply(prior, view) {
    const saved = [...prior.saved, ...view.fragments]
    const outputMatches = saved.length === chunks.length &&
      saved.every((part, i) => part.ordinal === i + 1 && part.text === chunks[i])
    let status = view.status
    if (status === 'done' || (status === 'uncertain' && saved.length >= chunks.length)) {
      status = outputMatches ? 'done' : 'failed'
    }
    const usageByRun = { ...prior.usageByRun }
    const newUsage = view.usage !== undefined && usageByRun[prior.runId] !== view.usage
    if (newUsage) usageByRun[prior.runId] = view.usage
    const receipts = Object.values(usageByRun)
    const usage = receipts.length ? receipts.reduce((sum, receipt) => sum + receipt, 0) : null
    const summary = { runBoot: view.boot, status, cursor: saved.length, ordinals: saved.map(part => part.ordinal),
      usage, usageByRun, outputMatches, attempts: prior.attempts }
    if (status === 'done' || status === 'failed') this.#save({ ...prior, saved, status, usageByRun, terminal: summary })
    else if (view.fragments.length || status !== prior.status || newUsage) {
      this.#save({ ...prior, saved, status, usageByRun })
    }
    return { boot: this.boot, ...summary }
  }

  persistProgress(runId, view) {
    const prior = this.#kv.get('matter.job')
    if (prior.runId !== runId || prior.terminal) return
    // Purge supplies all fragments for this attempt. Keep those already saved in Matter.
    this.#apply(prior, { ...view, fragments: view.fragments.slice(prior.saved.length - prior.offset) })
  }

  async read() {
    for (;;) {
      const prior = this.#kv.get('matter.job')
      if (prior.terminal) return { boot: this.boot, ...prior.terminal }
      if (prior.pendingStart) {
        await this.#startReplacement(prior)
        continue
      }
      const view = await this.#run(prior.runId).observeForMatter(prior.saved.length - prior.offset, prior.runId)
      if (this.#kv.get('matter.job').version !== prior.version) continue
      // A purged, interrupted run handed off its cursor before sealing. A refused
      // admission has no prior progress and must close without spending another attempt.
      if (view.status === 'sealed') view.status = prior.status === 'uncertain' ? 'uncertain' : 'failed'
      return this.#apply(prior, view)
    }
  }

  async bench(runId, via) {
    const target = via ? this.#run(runId) : this
    return target.execute({ runId, gate: false, offset: 0 })
  }
}

export default {
  async fetch(request, env) {
    if (env.MODEL_MODE !== 'fake' || env.ZHIHU_MODE !== 'fake') return new Response(null, { status: 503 })
    const [, kind, id, op] = new URL(request.url).pathname.split('/')
    if (kind === 'probe' && op === 'health') return json({ model: env.MODEL_MODE, sources: env.ZHIHU_MODE })
    const namespace = { matter: env.MATTERS, pi: env.PI_RUNS, fake: env.METRICS }[kind]
    if (!namespace || !/^[a-z0-9-]{1,80}$/.test(id)) return new Response(null, { status: 404 })
    const target = named(namespace, kind === 'fake' ? 'p4-ledger' : id)
    const body = request.method === 'POST' ? await request.json() : {}
    if (kind === 'pi' && (op === 'start' || op === 'execute') && body.runId !== id) {
      return new Response(null, { status: 400 })
    }
    let value
    if (kind === 'fake' && op === 'count') value = await target.count(id)
    else if (kind === 'fake' && op === 'snapshot') value = await target.snapshot()
    else if (kind === 'fake' && op === 'budget' && request.method === 'POST') {
      await target.budget(body.open)
      value = true
    }
    else if (kind === 'fake' && op === 'permit' && request.method === 'POST') value = await target.permit(id)
    else if (kind === 'fake' && op === 'release') value = await target.release(id)
    else if (kind !== 'fake' && op === 'abort') {
      try { await target.crash() }
      catch (error) {
        if (error.message !== 'p4_fixture_requested_abort') throw error
        return Response.json({ error: 'fixture_abort' }, { status: 503 })
      }
      throw Error('expected_fixture_abort')
    }
    else if (kind === 'pi' && op === 'start') value = await target.start(body)
    else if (kind === 'pi' && op === 'execute') value = await target.execute(body)
    else if (kind === 'pi' && op === 'hold-observe' && request.method === 'POST') {
      await target.holdObservations(body.count)
      value = true
    }
    else if (kind === 'pi' && op === 'cursors') value = await target.cursors()
    else if (kind === 'pi' && op === 'settled') {
      const { status, reason } = await target.readPiSubmission()
      value = { status, reason }
    }
    else if (kind === 'pi' && op === 'audit') value = await target.audit(body.entryId ?? null)
    else if (kind === 'pi' && op === 'purge') {
      value = await target.purge(body.entryId, id)
      if (!value) return Response.json({ error: 'fixture_purge_requires_settled_run' }, { status: 409 })
    }
    else if (kind === 'matter' && op === 'legacy-full') { await target.restoreLegacyFull(body.runId); value = true }
    else if (kind === 'matter' && op === 'identity') value = namespace.idFromName(id).toString()
    else if (kind === 'matter' && op === 'begin') value = await target.begin(body)
    else if (kind === 'matter' && op === 'read') value = await target.read()
    else if (kind === 'matter' && op === 'retry') {
      try { value = await target.retry(body.checkpoint) }
      catch (error) {
        if (error.message !== 'fixture_invalid_retry') throw error
        return Response.json({ error: 'fixture_invalid_retry' }, { status: 409 })
      }
    }
    else if (kind === 'matter' && op === 'bench') value = await target.bench(body.runId, body.via)
    else return new Response(null, { status: 404 })
    return json(value)
  },
}
