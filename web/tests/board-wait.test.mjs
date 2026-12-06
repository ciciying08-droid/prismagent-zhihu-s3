// 认知剖面生成中的等待画面：步骤只按后端真实信号推进，没有节点时层不可打开，失败后给重试。
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { boardWait, lockedLayers } from '../src/ui/boardWait.ts'
import { connect } from '../../scripts/competition-pages.mjs'

const searching = '正在查找相关材料…'
const chain = (A2, A3_1, A3_2, A4) => ({ A2, A3_1, A3_2, A4 })
const user = { id: 'u', source: 'user', materials: [] }
const pending = { id: 'p', source: 'ai', missingSlot: 'limit', materials: [] }
const quoted = { id: 'r', source: 'ai', ref: 'ref-1', materials: [] }
const ai = { id: 'a', source: 'ai', materials: [] }
const matter = (generation, extra = {}) =>
  ({ id: 'm', generating: true, generation, status: '已登记 6 份材料，正在核对适用的主张。', clues: [user, pending, quoted], ...extra })
const states = wait => wait.steps.map(step => step.state)

test('检索中：只有检索进行中，后两步等待', () => {
  const wait = boardWait(matter(chain('pending', 'pending', 'pending', 'pending'), { status: searching }))
  assert.equal(wait.phase, 'waiting')
  assert.deepEqual(states(wait), ['doing', 'todo', 'todo'])
  assert.deepEqual(wait.steps.map(step => step.label), ['检索知乎与全网材料', '整理主张与隐含假设', '核对证据'])
})

test('生成命令刚返回、还没收到生成链时按等待处理', () => {
  const wait = boardWait(matter(undefined, { status: '' }))
  assert.equal(wait.phase, 'waiting')
  assert.deepEqual(states(wait), ['doing', 'todo', 'todo'])
})

test('检索完成后整理与核对并行；用户原话、待补充与引用节点不算生成结果', () => {
  const wait = boardWait(matter(chain('running', 'running', 'pending', 'pending')))
  assert.equal(wait.phase, 'waiting')
  assert.deepEqual(states(wait), ['done', 'doing', 'doing'])
  assert.match(wait.steps[0].note, /已登记 6 份材料/)
})

test('各步骤只按自己的任务状态完成，第二批没结束时整理仍在进行', () => {
  assert.deepEqual(states(boardWait(matter(chain('completed', 'running', 'pending', 'pending')))), ['done', 'doing', 'done'])
  assert.deepEqual(states(boardWait(matter(chain('completed', 'completed', 'running', 'pending')))), ['done', 'doing', 'done'])
  assert.deepEqual(states(boardWait(matter(chain('uncertain', 'completed', 'completed', 'running')))), ['done', 'done', 'doing'])
})

test('没找到材料时如实说明，不显示为核对完成', () => {
  const wait = boardWait(matter(chain('completed', 'running', 'pending', 'pending'),
    { missingMaterial: true, status: '暂未找到可核对的材料，可以贴一段文字或一个链接。' }))
  assert.match(wait.steps[0].note, /暂未找到/)
  assert.equal(wait.steps[2].state, 'skipped')
})

test('第一批失败而链仍在运行时继续等待，并说明在尝试下一批', () => {
  const wait = boardWait(matter(chain('completed', 'failed', 'running', 'pending')))
  assert.equal(wait.phase, 'waiting')
  assert.equal(wait.steps[1].state, 'doing')
  assert.match(wait.steps[1].note, /第一批没有成功/)
})

test('链结束且失败：没有节点时显示失败，有节点时只提示部分失败', () => {
  const generation = chain('completed', 'failed', 'failed', 'completed')
  const failed = boardWait(matter(generation, { generating: false }))
  assert.equal(failed.phase, 'failed')
  assert.deepEqual(states(failed), ['done', 'failed', 'done'])
  assert.equal(boardWait(matter(generation, { generating: false, clues: [user, ai] })).phase, 'partial')
  // 别的任务（例如助手提问）还在跑，不能让生成链看起来仍在进行。
  assert.equal(boardWait(matter(generation, { generating: true })).phase, 'failed')
})

test('第一批结束且有节点后撤下等待层；链结束后不再提示', () => {
  // 节点逐个流出，第一批没结束时仍在等待。
  assert.equal(boardWait(matter(chain('running', 'running', 'pending', 'pending'), { clues: [user, ai] })).phase, 'waiting')
  assert.equal(boardWait(matter(chain('running', 'completed', 'pending', 'pending'), { clues: [user, ai] })).phase, 'filling')
  assert.equal(boardWait(matter(chain('completed', 'failed', 'running', 'pending'), { clues: [user, ai] })).phase, 'filling')
  // “可以试做”不落在任何一层，只有它时五层仍是空的。
  const trial = { ...ai, kind: '可以试做' }
  assert.equal(boardWait(matter(chain('completed', 'completed', 'running', 'pending'), { clues: [user, trial] })).phase, 'waiting')
  assert.equal(boardWait(matter(chain('completed', 'completed', 'completed', 'completed'), { generating: false, clues: [ai] })).phase, 'idle')
  assert.equal(boardWait(matter(undefined, { generating: false })).phase, 'idle')
})

test('层锁定：第一批出来前全锁，之后只锁还空着的层，链结束后全部可点', () => {
  const counts = [2, 0, 1, 0, 0]
  const running = chain('running', 'running', 'pending', 'pending')
  assert.deepEqual(lockedLayers(matter(running), counts), [true, true, true, true, true])
  assert.deepEqual(lockedLayers(matter(chain('running', 'completed', 'pending', 'pending'), { clues: [user, ai] }), counts),
    [false, true, false, true, true])
  const done = matter(chain('completed', 'completed', 'completed', 'completed'), { generating: false, clues: [ai] })
  assert.deepEqual(lockedLayers(done, counts), [false, false, false, false, false])
  const failed = matter(chain('completed', 'failed', 'failed', 'completed'), { generating: false })
  assert.deepEqual(lockedLayers(failed, counts), [false, false, false, false, false])
})

for (const [name, path, mobile] of [['电脑版', 'web/artwork/PrismAgent-电脑版-V2.1.html', false],
  ['手机版', 'web/artwork/mobile/index.html', true]]) {
  test(name + '打包后：剖面页挂上等待层，打开层之前检查锁定', async () => {
    const html = await readFile(new URL('../../' + path, import.meta.url), 'utf8')
    const ui = connect(/<script type="module">([\s\S]*?)<\/script>/.exec(html)[1], 'adapter.js', mobile)
    const start = ui.indexOf('function PrismPhase3Board(')
    const board = ui.slice(start, ui.indexOf('function bi(', start))
    assert.match(ui, /^import \{[^}]*BoardWaitLayer,lockedLayers,LOCK_HINT[^}]*\} from "\.\/adapter\.js"/)
    assert.match(board, /H\(BoardWaitLayer,\{React:y,H,key:matter\.id,matter,retry:\(\)=>run\(\{type:"board"\}\)/)
    assert.match(board, /function visit\(index,source=null,fromMap=false\)\{\s*if\(blocked\(index\)\)return;/)
    assert.match(board, /async function start\(\)\{\s*if\([^)]*blocked\(/)
    assert.match(board, /else if\(!blocked\(destination\)\)openLayer\(destination\)/)
    assert.match(board, /H\(ReviewProgress,\{matter,explored,current:active,onOpen:openFromMap,disabled:!!motion,locks\}\)/)
    assert.match(ui, /"aria-disabled":locks\?\.\[index\]\|\|undefined/)
  })
}
