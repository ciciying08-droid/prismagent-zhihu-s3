import assert from 'node:assert/strict'
import test from 'node:test'
import { followMatter, restartDelay, RESTART_MAX_MS } from '../../src/ui/useMatter.ts'

const matter = seq => ({ id: 'm1', seq, messages: [], clues: [] })

function sink(initial) {
  let current = initial
  const log = []
  return { log, current: () => current, commit: next => { current = next; log.push(next.seq) }, gone: () => log.push('gone'), connection: () => {} }
}

test('restart delay doubles from one second and stays at or below sixty seconds', () => {
  const top = restartDelay
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 20].map(n => top(n, () => 1)), [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000])
  for (let n = 1; n < 40; n++) {
    for (const r of [0, 0.5, 0.999]) {
      const ms = top(n, () => r)
      assert.ok(ms >= 800 && ms <= RESTART_MAX_MS, `${n} ${r} ${ms}`)
    }
  }
})

test('a subscription that keeps stopping backs off instead of reconnecting every second', async () => {
  const controller = new AbortController()
  const waits = []
  let calls = 0
  const api = {
    // 模拟“连续五次协议错误”或不可重试错误：watch 一开始就抛出
    async *watch() { calls++; throw new Error('连续五次协议错误') },
  }
  const sleep = async ms => {
    waits.push(ms)
    if (waits.length === 10) controller.abort()
  }
  await followMatter(api, 'm1', controller.signal, sink(matter(3)), { sleep, random: () => 1 })
  assert.equal(calls, 10)
  assert.deepEqual(waits, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000, 60000])
})

test('progress resets the backoff and the next watch resumes from the last applied seq', async () => {
  const controller = new AbortController()
  const waits = []
  const sinces = []
  let call = 0
  const api = {
    async *watch(id, since) {
      sinces.push(since)
      call++
      if (call === 3) {
        yield { type: 'patch', seq: 4, set: {} }
        yield { type: 'patch', seq: 5, set: {} }
      }
      if (call === 5) {
        yield { type: 'gone', seq: 6 }
        return
      }
      throw new Error('stopped')
    },
  }
  const target = sink(matter(3))
  await followMatter(api, 'm1', controller.signal, target, { sleep: async ms => { waits.push(ms) }, random: () => 1 })
  assert.deepEqual(waits, [1000, 2000, 1000, 2000])
  assert.deepEqual(sinces, [3, 3, 3, 5, 5])
  assert.deepEqual(target.log, [4, 5, 'gone'])
})

test('cancelling during the backoff ends the loop without another request', async () => {
  const controller = new AbortController()
  let calls = 0
  const api = { async *watch() { calls++; throw new Error('stopped') } }
  const done = followMatter(api, 'm1', controller.signal, sink(matter(1)), { random: () => 1 })
  await new Promise(resolve => setTimeout(resolve, 10))
  controller.abort()
  await done
  assert.equal(calls, 1)
})
