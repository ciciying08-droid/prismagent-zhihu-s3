// 命令序列化自检（任务 F）：每种命令的样例做 JSON.stringify → JSON.parse 往返，结果必须与原值相同。
// 运行：node tests/commands.mjs（Node 22.18+ 可直接读取只含可擦除类型语法的 .ts 文件）
import assert from 'node:assert/strict'
import { commandSamples } from '../src/api/commandSamples.ts'
import { overWire, sameData } from '../src/api/wire.ts'

let checked = 0
for (const command of commandSamples) {
  const wire = JSON.parse(JSON.stringify(command))
  assert.deepStrictEqual(wire, command, 'round trip changed: ' + command.type)
  assert.ok(sameData(command, overWire(command)), command.type)
  checked++
}
const types = new Set(commandSamples.map((c) => c.type))

// 反例：含函数、Date、NaN 的命令必须被拦下（本地适配器在 execute 里用同一个 overWire）
for (const bad of [
  { type: 'geoAnnotate', key: '1:x', update: (x) => x },
  { type: 'save', judgment: { at: new Date(0) } },
  { type: 'labValue', id: 'metric/collect', value: Number.NaN },
])
  assert.throws(() => overWire(bad), /命令不是纯数据/, 'should reject ' + bad.type)

console.log(`PASS commands: ${checked} samples, ${types.size} command types round-trip as plain JSON; 3 counter-examples rejected`)

// T10 在线传输层：假传输单元测试（SSE 分帧、续传、去重、gone、幂等重发、409）
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
// 两层期限：单个用例 10 秒（node:test 记为 cancelled，退出码非零）；整个进程 60 秒硬截止，
// 防止微任务空转让 node:test 的计时器无法触发。超时被杀时 status 为 null，同样判失败。
const adapter = spawnSync(process.execPath, ['--test', '--test-isolation=none', '--test-timeout=10000', fileURLToPath(new URL('./adapter/*.test.mjs', import.meta.url)), fileURLToPath(new URL('./adapter/cross-tab.browser.mjs', import.meta.url))], {
  stdio: 'inherit', timeout: 60_000, killSignal: 'SIGKILL',
})
assert.ok(adapter.signal === null, 'adapter tests killed by the process deadline (' + adapter.signal + ')')
assert.equal(adapter.status, 0, 'adapter tests failed')
console.log('PASS adapter: remote transport tests')
