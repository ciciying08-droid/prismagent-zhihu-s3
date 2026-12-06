import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { backend, observations, target, viewports } from './lib.mjs'

const commit = execFileSync('git',['rev-parse','HEAD'],{cwd:import.meta.dirname,encoding:'utf8'}).trim()
if (backend) {
  assert.equal(process.argv.length,2,'冻结运行必须执行全集')
  assert.deepEqual(viewports.map(v=>v.width).sort(),[1280,375],'冻结要求双视口')
  if (process.env.PRISM_E2E_EVIDENCE) assert.equal(observations.commit,commit,'取证提交必须匹配')
}
console.log('T13',commit,target,backend ? '冻结' : '开发')
const files = ['paths.e2e.mjs','matrix.e2e.mjs'].map(name=>join(import.meta.dirname,name))
const result = spawnSync(process.execPath,['--test','--test-concurrency=1','--test-timeout=180000',...process.argv.slice(2),...files],{stdio:'inherit',timeout:900000})
process.exitCode = result.status ?? 1
