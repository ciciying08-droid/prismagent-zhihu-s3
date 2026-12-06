import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
process.env.WRANGLER_SEND_METRICS = 'false'
process.env.CLOUDFLARE_INCLUDE_PROCESS_ENV = 'false'
const { unstable_dev, unstable_readConfig } = require('wrangler')
const config = unstable_readConfig({ config: fileURLToPath(new URL('../../../wrangler.jsonc', import.meta.url)) })
const scratch = await mkdtemp(join(tmpdir(), 'prism-p4-'))
const fixture = fileURLToPath(new URL('./p4-worker.fixture.mjs', import.meta.url))
const line = (check, details) => console.log(JSON.stringify({ check, ...details }))
const name = kind => `${kind}-${randomUUID()}`
const expectedCount = (permitted, requests) => ({ permitted, requests, firstRequestPermitted: requests ? true : null })
const counts = (run, permitted = 1, requests = 1) => assert.deepEqual(run, expectedCount(permitted, requests))
const ms = n => Math.round(n * 100) / 100
const quantile = (sample, q) => [...sample].sort((a, b) => a - b)[Math.ceil(sample.length * q) - 1]
let server

try {
  const configPath = join(scratch, 'wrangler.json')
  await writeFile(configPath, JSON.stringify({ name: 'prism-p4-local', main: fixture,
    compatibility_date: config.compatibility_date, compatibility_flags: config.compatibility_flags,
    durable_objects: config.durable_objects, migrations: config.migrations,
    vars: { MODEL_MODE: 'fake', ZHIHU_MODE: 'fake' }, workers_dev: false,
  }))
  server = await unstable_dev(fixture, { config: configPath, local: true, persist: false,
    ip: '127.0.0.1', port: 0, inspectorPort: 0, logLevel: 'error',
    experimental: { disableExperimentalWarning: true, disableDevRegistry: true, watch: false },
  })
  const origin = `http://127.0.0.1:${server.port}`
  async function request(kind, id, op, data) {
    return fetch(`${origin}/${kind}/${id}/${op}`, { redirect: 'error', signal: AbortSignal.timeout(15_000),
      ...(data === undefined ? {} : { method: 'POST', body: JSON.stringify(data) }),
    })
  }
  async function call(kind, id, op, data) {
    const response = await request(kind, id, op, data)
    const value = await response.json()
    assert.equal(response.status, 200, `${kind}/${op}: ${JSON.stringify(value)}`)
    return value
  }
  async function until(read, accept) {
    const deadline = performance.now() + 12_000
    let last
    do {
      last = await read()
      if (accept(last)) return last
      await sleep(20)
    } while (performance.now() < deadline)
    assert.fail(`observation timeout: ${JSON.stringify(last)}`)
  }
  async function abort(kind, id) {
    const response = await request(kind, id, 'abort', {})
    assert.equal(response.status, 503, `${kind} abort should interrupt its request`)
    assert.deepEqual(await response.json(), { error: 'fixture_abort' })
  }
  const matter = (id, op, data) => call('matter', id, op, data)
  const pi = (id, op, data) => call('pi', id, op, data)
  const ledger = (runId, op = 'count') => call('fake', runId, op)
  const allRuns = () => ledger('all', 'snapshot')
  const expectedRuns = {}
  async function checkRun(runId, permitted = 1, requests = 1) {
    counts(await ledger(runId), permitted, requests)
    expectedRuns[`run:${runId}`] = expectedCount(permitted, requests)
  }

  // Hold exactly these observations after Pi captures the view, then commit the competing action.
  async function interleaveReads(matterId, runId, count, action) {
    const cursorCount = (await pi(runId, 'cursors')).length
    await pi(runId, 'hold-observe', { count })
    const pending = Promise.all(Array.from({ length: count }, () => matter(matterId, 'read')))
    let result
    try {
      await until(() => pi(runId, 'cursors'), cursors => cursors.length === cursorCount + count)
      result = await action()
    } finally {
      await pi(runId, 'hold-observe', { count: 0 })
    }
    return { result, delayed: await pending }
  }

  const health = await call('probe', 'local', 'health')
  assert.deepEqual(health, { model: 'fake', sources: 'fake' })
  line('environment', { ...health, node: process.version, platform: process.platform, arch: process.arch,
    wrangler: require('wrangler/package.json').version, workerd: require('workerd/package.json').version,
    compatibilityDate: config.compatibility_date })

  const unopened = name('purge-first'), unopenedSpec = { runId: unopened, offset: 0 }
  await pi(unopened, 'purge', {})
  assert.equal((await pi(unopened, 'start', unopenedSpec)).accepted, false)
  assert.equal((await pi(unopened, 'audit')).hasJob, false)

  for (const op of ['start', 'execute']) {
    const pathId = name('path'), bodyId = name('body')
    const before = await allRuns()
    const response = await request('pi', pathId, op, { runId: bodyId, offset: 0 })
    assert.equal(response.status, 400, op + ' must reject a mismatched runId')
    for (const id of [pathId, bodyId]) assert.equal((await pi(id, 'audit')).hasJob, false)
    assert.deepEqual(await allRuns(), before)
  }
  const sealedOwner = name('sealed-matter'), sealedBefore = await allRuns()
  assert.equal((await matter(sealedOwner, 'begin', unopenedSpec)).accepted, false)
  const sealedCursors = await pi(unopened, 'cursors')
  await abort('matter', sealedOwner)
  const refused = await matter(sealedOwner, 'read')
  assert.equal(refused.status, 'failed', 'sealed admission must be terminal')
  assert.equal(refused.cursor, 0)
  assert.equal((await request('matter', sealedOwner, 'retry', {})).status, 409)
  await rereadTerminal(sealedOwner, refused)
  assert.deepEqual(await pi(unopened, 'cursors'), sealedCursors, 'begin must persist the refused admission')
  assert.deepEqual(await allRuns(), sealedBefore)

  // Concurrent first deliveries exercise the await between checking the ledger and writing the job.
  const racing = name('racing')
  const raceSpec = { runId: racing, offset: 0, gate: true }
  const firstAdmission = pi(racing, 'start', { ...raceSpec, holdAdmission: true })
  await until(allRuns, rows => !!rows['run:' + racing])
  const secondAdmission = pi(racing, 'start', raceSpec)
  const purgeDuringAdmission = request('pi', racing, 'purge', {})
  // The first admission holds the Pi input gate. Queue both competing RPCs before opening it.
  await sleep(100)
  await ledger(racing + '-admission', 'release')
  assert.equal((await firstAdmission).accepted, true)
  assert.equal((await secondAdmission).accepted, false)
  assert.equal((await purgeDuringAdmission).status, 409)
  await ledger(racing, 'release')
  await until(() => pi(racing, 'audit'), row => row.hasResult)
  await checkRun(racing)

  const deniedRun = name('denied'), deniedMatter = name('denied-matter')
  assert.equal(await call('fake', deniedRun, 'permit', {}), true)
  assert.equal((await matter(deniedMatter, 'begin', { runId: deniedRun, gate: false, offset: 0 })).accepted, true)
  const denied = await until(() => matter(deniedMatter, 'read'), value => value.status !== 'running')
  assert.equal(denied.status, 'failed')
  assert.equal(denied.cursor, 0)
  await checkRun(deniedRun, 1, 0)
  line('permit_denied', { outcome: 'pass', status: denied.status, requests: 0 })

  async function assertRetryRejected(matterId, runId, prior) {
    const before = await allRuns()
    const response = await request('matter', matterId, 'retry', {})
    assert.equal(response.status, 409, `retry while ${prior.status}`)
    assert.deepEqual(await response.json(), { error: 'fixture_invalid_retry' })
    assert.deepEqual(await matter(matterId, 'read'), prior)
    await checkRun(runId)
    assert.deepEqual(await allRuns(), before, 'rejected retry must not start or charge any run')
  }

  // Keep the model deterministically in flight until the test releases it.
  const matterId = name('restore'), runId = name('original'), spec = { runId, gate: true, offset: 0 }
  assert.equal((await matter(matterId, 'begin', spec)).accepted, true)
  const first = await until(() => matter(matterId, 'read'), value => value.cursor === 1)
  assert.equal(first.status, 'running')
  assert.equal((await request('pi', runId, 'purge', {})).status, 409)
  await assertRetryRejected(matterId, runId, first)
  const starts = await Promise.all(Array.from({ length: 3 }, () => pi(runId, 'start', spec)))
  assert.deepEqual(starts.map(x => x.accepted), [false, false, false])
  await checkRun(runId)
  const cursorsBeforeAbort = await pi(runId, 'cursors')
  await abort('matter', matterId)
  const resumed = await matter(matterId, 'read')
  // The first read after MatterDO reopens must continue from the persisted cursor, not reread from 0.
  const cursorsAfterReopen = await pi(runId, 'cursors')
  assert.equal(cursorsAfterReopen.length, cursorsBeforeAbort.length + 1)
  assert.equal(cursorsAfterReopen.at(-1), 1)
  assert.notEqual(resumed.boot, first.boot)
  assert.equal(resumed.status, 'running')
  assert.equal(resumed.cursor, first.cursor)
  assert.notEqual(resumed.boot, resumed.runBoot)
  assert.equal(resumed.runBoot, first.runBoot)
  const { result: restored, delayed: [lateRead] } = await interleaveReads(matterId, runId, 1, async () => {
    await ledger(runId, 'release')
    return until(() => matter(matterId, 'read'), value => value.status === 'done')
  })
  assert.deepEqual(lateRead, restored, 'stale read must preserve same-run progress')
  await assertRetryRejected(matterId, runId, restored)
  line('retry_rejected', { outcome: 'pass', states: [first.status, restored.status], attempts: restored.attempts })
  assert.equal(restored.boot, resumed.boot)
  assert.equal(restored.runBoot, first.runBoot)
  assert.deepEqual(restored.ordinals, [1, 2])
  assert.equal(restored.cursor, 2)
  assert.equal(restored.outputMatches, true)
  assert.equal(restored.usage, 92)
  assert.equal((await pi(runId, 'start', spec)).accepted, false)
  await checkRun(runId)
  line('matter_abort_recovery_and_dedup', { outcome: 'pass', matterBootBefore: first.boot, matterBootAfter: restored.boot,
    runBoot: restored.runBoot, cursorBefore: first.cursor, cursorAfter: restored.cursor, ordinals: restored.ordinals,
    outputMatches: restored.outputMatches, firstObserveCursorAfterReopen: cursorsAfterReopen.at(-1), duplicateAccepted: starts.filter(x => x.accepted).length,
    duplicateAfterCompletionAccepted: false, upstream: await ledger(runId), fakeUsageTokens: restored.usage })

  const control = name('control')
  assert.equal((await pi(control, 'execute', { runId: control, gate: false, offset: 0 })).status, 'done')
  await checkRun(control)
  const before = await pi(runId, 'audit')
  const lookup = { entryId: (await pi(control, 'audit')).entryId }
  const otherBefore = await pi(control, 'audit', lookup)
  assert.ok(before.conversation && before.history >= 2 && before.entryId && before.hasJob && before.hasResult)
  assert.ok(otherBefore.conversation && otherBefore.history >= 2)
  async function purgeAndReopen(id, prior) {
    const lookup = { entryId: prior.entryId }
    assert.equal((await pi(id, 'audit', lookup)).oldEntryReadable, lookup.entryId ? true : null)
    const empty = await pi(id, 'purge', lookup)
    assert.equal(empty.boot, prior.boot)
    const beforeReplay = await allRuns()
    assert.equal((await pi(id, 'start', { runId: id, offset: 0 })).accepted, false, 'first purge must seal the run')
    assert.deepEqual(await pi(id, 'audit', lookup), empty)
    assert.deepEqual(await allRuns(), beforeReplay)
    assert.deepEqual(await pi(id, 'purge', lookup), empty)
    await abort('pi', id)
    const reopened = await pi(id, 'audit', lookup)
    assert.notEqual(reopened.boot, prior.boot)
    for (const row of [empty, reopened]) {
      assert.deepEqual(row, { id: prior.id, boot: row.boot, conversation: false, history: 0, entryId: null,
        oldEntryReadable: lookup.entryId ? false : null, hasJob: false, hasResult: false, hasUsage: false, fragments: 0, alarm: false })
    }
    assert.deepEqual(await pi(id, 'purge', lookup), reopened)
  }
  async function assertSealed(id, spec, entryId) {
    const lookup = { entryId }
    const before = await pi(id, 'audit', lookup)
    const ledgerBefore = await allRuns()
    const [cleanup, late] = await Promise.all([pi(id, 'purge', lookup), pi(id, 'start', spec)])
    assert.deepEqual(cleanup, before)
    assert.equal(late.accepted, false, 'purged run accepted a delayed start')
    assert.deepEqual(await pi(id, 'audit', lookup), before)
    assert.deepEqual(await allRuns(), ledgerBefore)
  }
  async function rereadTerminal(id, previous) {
    await abort('matter', id)
    const read = await matter(id, 'read')
    assert.notEqual(read.boot, previous.boot)
    assert.deepEqual(read, { ...previous, boot: read.boot })
    return read
  }
  await purgeAndReopen(runId, before)
  await assertSealed(runId, spec, before.entryId)
  const reread = await rereadTerminal(matterId, restored)
  assert.deepEqual(await pi(runId, 'cursors'), [], 'terminal read must use the MatterDO summary')
  // Eviction can change an unrelated object's instance token between audits.
  await abort('pi', control)
  const otherAfter = await pi(control, 'audit', lookup)
  assert.notEqual(otherAfter.boot, otherBefore.boot)
  assert.equal(otherAfter.oldEntryReadable, true)
  assert.deepEqual(otherAfter, { ...otherBefore, boot: otherAfter.boot })
  await checkRun(runId)
  line('purge_same_name', { outcome: 'pass', usageAfterPurge: reread.usage, controlUnchanged: true })

  const interruptedMatter = name('interrupted'), oldRun = name('lost')
  await matter(interruptedMatter, 'begin', { runId: oldRun, gate: true, offset: 0 })
  const partial = await until(() => matter(interruptedMatter, 'read'), value => value.cursor === 1)
  assert.equal(partial.status, 'running')
  await checkRun(oldRun)
  await abort('pi', oldRun)
  const uncertain = await matter(interruptedMatter, 'read')
  assert.equal(uncertain.status, 'uncertain')
  assert.equal(uncertain.cursor, 1)
  assert.notEqual(uncertain.runBoot, partial.runBoot)
  assert.equal((await pi(oldRun, 'start', { runId: oldRun, gate: true, offset: 0 })).accepted, false)
  const oldPiSubmission = await pi(oldRun, 'settled')
  assert.deepEqual(oldPiSubmission, { status: 'unanswered', reason: 'interrupted' })
  const oldUpstreamBeforeRetry = await ledger(oldRun)
  counts(oldUpstreamBeforeRetry)
  // The script only asks for a retry. MatterDO checks the gap and allocates the new runId.
  // Both reads have captured attempt 1 when retry commits attempt 2.
  const { result: retried, delayed } = await interleaveReads(interruptedMatter, oldRun, 2,
    () => matter(interruptedMatter, 'retry', {}))
  for (const read of delayed) {
    assert.equal(read.attempts, 2, 'stale read must follow the accepted retry')
    assert.equal(read.runBoot, retried.boot)
  }
  const replacement = retried.runId
  assert.equal(retried.accepted, true)
  assert.equal(typeof replacement, 'string')
  assert.match(replacement, /^replacement-/)
  assert.notEqual(replacement, oldRun)
  const repaired = await until(() => matter(interruptedMatter, 'read'), value => value.status === 'done')
  assert.deepEqual(repaired.ordinals, [1, 2])
  assert.equal(repaired.outputMatches, true)
  assert.equal(repaired.attempts, 2)
  await checkRun(oldRun)
  await checkRun(replacement)
  await assertRetryRejected(interruptedMatter, replacement, repaired)
  await purgeAndReopen(oldRun, await pi(oldRun, 'audit'))
  line('pi_abort_explicit_retry', { outcome: 'pass', oldRunBoot: partial.runBoot, reopenedRunBoot: uncertain.runBoot,
    states: [partial.status, uncertain.status, repaired.status], cursorBeforeRetry: uncertain.cursor, oldPiSubmission,
    allocatedBy: 'MatterDO', replacementRunId: replacement,
    oldUpstreamBeforeRetry, oldUpstreamAfterRetry: await ledger(oldRun), replacementUpstream: await ledger(replacement),
    ordinals: repaired.ordinals, outputMatches: repaired.outputMatches })

  const unreadOwner = name('unread-matter'), unreadRun = name('unread-run')
  await matter(unreadOwner, 'begin', { runId: unreadRun, gate: true, offset: 0 })
  await until(() => pi(unreadRun, 'audit'), row => row.fragments === 1)
  await abort('pi', unreadRun)
  await purgeAndReopen(unreadRun, await pi(unreadRun, 'audit'))
  await abort('matter', unreadOwner)
  const unread = await matter(unreadOwner, 'read')
  assert.equal(unread.status, 'uncertain')
  assert.deepEqual(unread.ordinals, [1], 'cleanup must hand off unread interrupted progress')
  const fill = await matter(unreadOwner, 'retry', {})
  assert.equal(fill.accepted, true)
  const filled = await until(() => matter(unreadOwner, 'read'), row => row.status === 'done')
  assert.deepEqual(filled.ordinals, [1,2])
  await checkRun(unreadRun)
  await checkRun(fill.runId)

  const unsentOwner = name('unsent-matter'), unsent = name('unsent')
  await matter(unsentOwner, 'begin', { runId: unsent, offset: 0, holdSend: true })
  await until(() => pi(unsent, 'audit'), row => row.submission === 'placed' && !row.fragments)
  await checkRun(unsent, 0, 0)
  await abort('pi', unsent)
  await purgeAndReopen(unsent, await pi(unsent, 'audit'))
  await abort('matter', unsentOwner)
  const gap = await matter(unsentOwner, 'read')
  assert.deepEqual([gap.status, gap.cursor, gap.attempts], ['uncertain', 0, 1])
  await checkRun(unsent, 0, 0)
  const replacementZero = await matter(unsentOwner, 'retry', {})
  assert.equal(replacementZero.accepted, true)
  assert.notEqual(replacementZero.runId, unsent)
  const complete = await until(() => matter(unsentOwner, 'read'), row => row.status === 'done')
  assert.deepEqual(complete.ordinals, [1, 2])
  assert.equal(complete.attempts, 2)
  assert.equal(complete.outputMatches, true)
  await ledger(unsent, 'release')
  await checkRun(unsent, 0, 0)
  await checkRun(replacementZero.runId)
  await assertRetryRejected(unsentOwner, replacementZero.runId, complete)

  async function interruptFirstAttempt(holdReplacement) {
    const matterId = name('gap'), runId = name('partial')
    await matter(matterId, 'begin', { runId, gate: true, offset: 0, holdReplacement })
    await until(() => matter(matterId, 'read'), view => view.cursor === 1)
    await abort('pi', runId)
    assert.equal((await matter(matterId, 'read')).status, 'uncertain')
    await checkRun(runId)
    return matterId
  }

  const capped = await interruptFirstAttempt(true)
  const second = await matter(capped, 'retry', {})
  assert.equal(second.accepted, true)
  await until(() => ledger(second.runId), row => row.requests === 1)
  await abort('pi', second.runId)
  await abort('matter', capped)
  const partialAfterLimit = await matter(capped, 'read')
  assert.equal(partialAfterLimit.status, 'uncertain')
  assert.equal(partialAfterLimit.attempts, 2)
  assert.deepEqual(partialAfterLimit.ordinals, [1])
  const beforeLimit = await allRuns()
  const exhausted = await matter(capped, 'retry', {})
  assert.deepEqual(exhausted, { accepted: false, status: 'uncertain', attempts: 2, cursor: 1 })
  assert.deepEqual(await matter(capped, 'read'), partialAfterLimit)
  assert.deepEqual(await allRuns(), beforeLimit, 'attempt limit must not start or charge any run')
  await checkRun(second.runId)
  line('attempt_limit', { outcome: 'pass', ...exhausted })

  const deniedRepair = await interruptFirstAttempt(false)
  const lateRun = name('late-budget'), lateMatter = name('late-matter')
  const admitted = await matter(lateMatter, 'begin', { runId: lateRun, offset: 0, holdSend: true })
  assert.equal(admitted.accepted, true)
  // Pi has submitted the prompt. Its transport is held before asking for the send permit.
  await until(() => pi(lateRun, 'audit'), row => row.history > 0)
  await call('fake', 'all', 'budget', { open: false })
  let late
  try {
    await ledger(lateRun, 'release')
    late = await until(() => matter(lateMatter, 'read'), row => row.status !== 'running')
    assert.equal(late.status, 'failed', 'budget closed after admission must block the send')
    assert.equal(late.cursor, 0)
    await checkRun(lateRun, 0, 0)
    line('budget_closed_before_send', { outcome: 'pass', status: late.status, received: 0 })
    const repair = await matter(deniedRepair, 'retry', {})
    assert.equal(repair.accepted, true)
    const view = await until(() => matter(deniedRepair, 'read'), row => row.status !== 'running')
    assert.equal(view.status, 'failed')
    assert.deepEqual(view.ordinals, [1])
    await checkRun(repair.runId, 0, 0)
    for (const via of [false, true]) {
      const runId = name('bench-denied')
      const result = await matter(name('bench-matter'), 'bench', { runId, via })
      assert.equal(result.status, 'failed', `bench via PiRunDO=${via} ignored denial`)
      await checkRun(runId, 0, 0)
    }
  } finally {
    await call('fake', 'all', 'budget', { open: true })
  }
  line('repair_and_bench_denial', { outcome: 'pass', requests: 0 })

  const failedAudit = await pi(lateRun, 'audit')
  await purgeAndReopen(lateRun, failedAudit)
  await assertSealed(lateRun, { runId: lateRun, offset: 0 }, failedAudit.entryId)
  await rereadTerminal(lateMatter, late)
  assert.deepEqual(await pi(lateRun, 'cursors'), [])

  for (const [checkpoint, readFirst] of [['before-submit', false], ['after-commit', false], ['after-commit', true]]) {
    const id = name('window'), owner = name('window-matter')
    await matter(owner, 'begin', { runId: id, offset: 0, checkpoint })
    const paused = await until(() => pi(id, 'audit'), row => row.checkpoint === checkpoint)
    const committed = checkpoint === 'after-commit'
    assert.equal(paused.hasResult, false)
    assert.equal(paused.hasUsage, committed)
    assert.equal(paused.history, committed ? 2 : 0)
    assert.equal((await request('pi', id, 'purge', {})).status, 409)
    await abort('pi', id)
    const disk = await pi(id, 'audit')
    assert.notEqual(disk.boot, paused.boot)
    assert.equal(disk.submission, committed ? 'done' : undefined)
    if (readFirst) assert.equal((await matter(owner, 'read')).status, 'done')
    // Purge itself must hand off the result even if the caller never polled Matter.
    await purgeAndReopen(id, await pi(id, 'audit'))
    await abort('matter', owner)
    const recovered = await matter(owner, 'read')
    assert.equal(recovered.status, committed ? 'done' : 'failed')
    assert.equal(recovered.cursor, committed ? 2 : 0)
    assert.equal(recovered.usage, committed ? 92 : null)
    assert.equal(recovered.outputMatches, committed)
    await checkRun(id, Number(committed), Number(committed))
    await rereadTerminal(owner, recovered)
    assert.deepEqual(await pi(id, 'cursors'), [])
    line(checkpoint, { outcome: 'pass', status: recovered.status, cursor: recovered.cursor, usage: recovered.usage })
  }

  // An uncertain admission may still be delivered to Pi ahead of the retry.
  // Exercise both orderings and crash either side of committing the new run ID.
  for (const race of ['retry-first', 'replace-first', 'after-seal', 'before-replacement-start', 'after-replacement-admission', 'old-first', 'old-partial']) {
    const owner = name('timeout-owner'), id = name('timeout-run')
    const spec = { runId: id, offset: 0, holdAdmission: true, admissionTimeout: 120, gate: race === 'old-partial', checkpoint: 'before-usage' }
    const original = { ...spec, owner: await matter(owner, 'identity') }
    const timeout = await request('matter', owner, 'begin', spec)
    assert.equal(timeout.status, 500)
    await timeout.text()
    await checkRun(id, 0, 0)
    if (race !== 'retry-first') assert.equal((await matter(owner, 'read')).status, 'uncertain')
    await ledger(id + '-admission', 'release')

    if (race === 'old-first') {
      assert.equal((await pi(id, 'start', original)).accepted, true)
      await until(() => pi(id, 'audit'), v => v.checkpoint === spec.checkpoint)
      const beforeRetry = await allRuns()
      assert.equal((await request('matter', owner, 'retry', {})).status, 409, 'a live redelivery still owns this run')
      await abort('pi', id)
      assert.equal((await request('matter', owner, 'retry', {})).status, 409, 'reconcile full old output before allocating')
      const done = await matter(owner, 'read')
      assert.deepEqual([done.status, done.ordinals, done.attempts], ['done', [1,2], 1])
      assert.deepEqual(await allRuns(), beforeRetry)
      await checkRun(id)
    } else if (race === 'old-partial') {
      assert.equal((await pi(id, 'start', original)).accepted, true)
      await until(() => pi(id, 'audit'), row => row.fragments === 1)
      await abort('pi', id)
      // Matter still holds cursor zero. Pi must deliver its newer fragment before replacement.
      const next = await matter(owner, 'retry', {})
      assert.equal(next.accepted, true)
      const done = await until(() => matter(owner, 'read'), row => row.status === 'done')
      assert.deepEqual([done.ordinals, done.attempts], [[1,2],2])
      assert.equal((await pi(next.runId, 'audit')).fragments, 1, 'replacement must start at the reconciled cursor')
      await checkRun(id)
      await checkRun(next.runId)
    } else {
      if (['after-seal', 'before-replacement-start', 'after-replacement-admission'].includes(race)) {
        const crash = await request('matter', owner, 'retry', { checkpoint: race })
        assert.equal(crash.status, 500)
        await crash.text()
      }
      let replacement
      if (['retry-first', 'replace-first', 'after-seal'].includes(race)) {
        const competing = await Promise.all([request('matter', owner, 'retry', {}), request('matter', owner, 'retry', {})])
        assert.deepEqual(competing.map(r => r.status).sort(), [200,409])
        replacement = (await competing.find(r => r.ok).json()).runId
      }
      const done = await until(() => matter(owner, 'read'), row => row.status === 'done')
      const [chargedRun] = Object.keys(done.usageByRun)
      if (replacement) assert.equal(chargedRun, replacement)
      assert.notEqual(chargedRun, id)
      assert.deepEqual([done.attempts, done.ordinals], [2,[1,2]])
      await checkRun(chargedRun)
      await checkRun(id, 0, 0)
    }
    const ledgerBefore = await allRuns()
    for (const op of ['start','execute']) {
      assert.equal((await pi(id, op, original)).accepted, false, 'superseded ' + op + ' must refuse original owner and parameters')
    }
    assert.equal((await pi(id, 'audit')).hasJob, false)
    assert.deepEqual(await allRuns(), ledgerBefore)
    if (race !== 'old-first' && race !== 'old-partial') {
      assert.equal(await call('fake', id, 'permit', {}), false, 'a sealed unused permit cannot be claimed')
      await checkRun(id, 0, 0)
    }
    line('admission-timeout', { outcome:'pass', race, old:await ledger(id) })
  }

  const legacyOwner = name('legacy'), legacyRun = name('legacy-full')
  await pi(legacyRun, 'purge', {})
  await matter(legacyOwner, 'legacy-full', { runId:legacyRun })
  await abort('matter', legacyOwner)
  const beforeLegacy = await allRuns()
  assert.equal((await request('matter', legacyOwner, 'retry', {})).status, 409, 'retry-first must close a full legacy cursor')
  const legacy = await matter(legacyOwner, 'read')
  assert.deepEqual([legacy.status, legacy.ordinals, legacy.usageByRun, legacy.attempts], ['done',[1,2],{},1])
  assert.deepEqual(await allRuns(), beforeLegacy)

  // Interrupt the actual Pi adapter while the stream is held at a known boundary.
  for (const [checkpoint, permitted, received] of [['after-permit',1,0], ['after-receipt',1,1]]) {
    const id = name('first-text'), owner = name('owner')
    await matter(owner, 'begin', { runId:id, offset:0, checkpoint })
    await until(() => pi(id, 'audit'), row => row.checkpoint === checkpoint && row.fragments === 0)
    await abort('pi', id)
    assert.equal((await matter(owner, 'read')).cursor, 0)
    const next = await matter(owner, 'retry', {})
    const done = await until(() => matter(owner, 'read'), row => row.status === 'done')
    assert.deepEqual(done.ordinals, [1,2])
    await checkRun(next.runId)
    await checkRun(id, permitted, received)
    line(checkpoint, { outcome:'pass', old:await ledger(id) })
  }

  for (const [checkpoint, wireUsage, tokens] of [
    ['before-usage','normal',null], ['before-done','normal',92], ['after-done','normal',92],
    ['before-done','absent',null], ['after-done','absent',null],
  ]) {
    for (const readFirst of [true,false]) {
      const id = name('full-text'), owner = name('owner')
      await matter(owner, 'begin', { runId:id, offset:0, checkpoint, wireUsage })
      const paused = await until(() => pi(id, 'audit'), row => row.checkpoint === checkpoint)
      const known = tokens === null ? {} : { [id]:tokens }
      assert.deepEqual([paused.submission, paused.fragments, paused.hasUsage], ['placed',2,tokens !== null])
      if (readFirst) {
        const live = await matter(owner, 'read')
        assert.deepEqual([live.status, live.usageByRun], ['running',known])
      }
      assert.equal((await request('pi', id, 'purge', {})).status, 409)
      await abort('pi', id)
      if (readFirst) assert.equal((await matter(owner, 'read')).status, 'done', 'complete interrupted output must close on read')
      await purgeAndReopen(id, await pi(id, 'audit'))
      await abort('matter', owner)
      const recovered = await matter(owner, 'read')
      assert.deepEqual([recovered.status,recovered.outputMatches,recovered.ordinals,recovered.attempts], ['done',true,[1,2],1])
      assert.deepEqual(recovered.usageByRun, known)
      assert.equal(recovered.usage, tokens)
      await assertRetryRejected(owner, id, recovered)
      line(checkpoint, { outcome:'pass', readFirst, wireUsage, usage:recovered.usage, known:paused.hasUsage })
    }
  }
  // Disconnect the fake HTTP body itself. The SDK can return an error message
  // after delivering all text and usage, or a normal message without a receipt.
  for (const [wireUsage, cut, tokens, invalidOutput] of [
    ['normal','before-usage',null,false], ['normal','before-done',92,false],
    ['absent','before-done',null,false], ['absent',null,null,false],
    ['components','before-done',92,false], ['partial',null,null,false],
    ['zero',null,0,false], ['zero','before-done',0,false], ['normal','before-done',92,true],
  ]) {
    const id = name('wire'), owner = name('wire-owner')
    await matter(owner, 'begin', { runId:id, offset:0, wireUsage, cut, invalidOutput })
    const audit = await until(() => pi(id, 'audit'), row => row.hasResult)
    assert.equal(audit.hasUsage, tokens !== null, 'persist exactly the received usage frames')
    await purgeAndReopen(id, audit)
    await abort('matter', owner)
    const read = await matter(owner, 'read')
    const state = invalidOutput ? 'failed' : 'done'
    assert.deepEqual([read.status, read.outputMatches, read.ordinals, read.attempts], [state,!invalidOutput,[1,2],1],
      'terminal state must reflect the validated durable body')
    assert.deepEqual(read.usageByRun, tokens === null ? {} : { [id]:tokens }, 'keep missing, zero and nonzero receipts distinct')
    assert.equal(read.usage, tokens)
    await assertRetryRejected(owner,id,read)
    line('wire', { outcome:'pass', wireUsage, cut, tokens, state })
  }

  for (const shortOutput of [true,false]) {
    const id = name('validation'), owner = name('owner')
    await matter(owner, 'begin', { runId:id, offset:0, checkpoint:'before-done', shortOutput, invalidOutput:!shortOutput })
    await until(() => pi(id, 'audit'), row => row.hasUsage)
    await abort('pi', id)
    await purgeAndReopen(id, await pi(id, 'audit'))
    await abort('matter', owner)
    const read = await matter(owner, 'read')
    assert.deepEqual(read.usageByRun, { [id]:92 }, 'handoff preserves usage on incomplete and invalid output')
    if (shortOutput) {
      assert.deepEqual([read.status,read.cursor], ['uncertain',1])
      const next = await matter(owner, 'retry', {})
      const done = await until(() => matter(owner, 'read'), row => row.status === 'done')
      assert.deepEqual(done.ordinals, [1,2])
      assert.deepEqual(done.usageByRun, { [id]:92, [next.runId]:92 })
      assert.equal(done.usage, 184)
      await checkRun(next.runId)
    } else {
      assert.deepEqual([read.status,read.outputMatches], ['failed',false], 'two invalid fragments must not count as done')
      await assertRetryRejected(owner,id,read)
    }
    await checkRun(id)
  }

  async function time(via) {
    const runId = name('bench-run'), matterId = name('bench-matter')
    const start = performance.now()
    const result = await matter(matterId, 'bench', { runId, via })
    const elapsed = performance.now() - start
    assert.equal(result.status, 'done')
    assert.equal(result.outputMatches, true)
    assert.ok(result.usage > 0)
    await checkRun(runId)
    assert.equal((await pi(runId, 'audit')).hasJob, via, 'named Pi must own only the separate bench run')
    return elapsed
  }
  const pairs = []
  for (let i = -2; i < 20; i++) {
    const viaFirst = i % 2 !== 0
    const firstMs = await time(viaFirst), secondMs = await time(!viaFirst)
    const [direct, separate] = viaFirst ? [secondMs, firstMs] : [firstMs, secondMs]
    if (i >= 0) pairs.push({ direct, separate, delta: separate - direct })
  }
  // Pass/fail uses the unrounded P50; rounding is for display only.
  const deltas = pairs.map(pair => pair.delta)
  const p50 = quantile(deltas, .5)
  line('local_paired_latency_ms', { outcome: p50 <= 150 ? 'pass' : 'fail', pairs: pairs.length, warmupPairs: 2,
    thresholdP50: 150, directP50: ms(quantile(pairs.map(pair => pair.direct), .5)),
    separateP50: ms(quantile(pairs.map(pair => pair.separate), .5)), deltaP50: ms(p50), deltaP90: ms(quantile(deltas, .9)),
    deltaMin: ms(Math.min(...deltas)), deltaMax: ms(Math.max(...deltas)),
    samples: pairs })
  assert.ok(p50 <= 150, 'P4 local additional P50 exceeded 150 ms')
  assert.deepEqual(await allRuns(), expectedRuns, 'every started or charged run must be accounted for')
  line('summary', { outcome: 'pass', paidRequests: 0 })
} finally {
  try { await server?.stop() }
  finally { await rm(scratch, { recursive: true, force: true, maxRetries: 3 }) }
}
