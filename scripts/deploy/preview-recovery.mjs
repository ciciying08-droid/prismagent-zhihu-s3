// Operator CLI for the named service binding on the team's isolated preview.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getPlatformProxy } from 'wrangler'
import { account, worker } from './preflight.mjs'

const usage = `node scripts/deploy/preview-recovery.mjs <action> <visitorId> [arguments]
  markEarly  <visitorId> <matterId>
  isolate    <visitorId>
  capture | manifest | release  <visitorId> <lockId>
  inspect    <visitorId> <lockId> <visitor|matter> <objectName>
  restore    <visitorId> <lockId> <visitor|matter> <objectName> <early|clean>`
export async function runDrill(drill, action, args) {
  if (action !== 'restore') return drill[action](...args)
  // Restarting the DO may disconnect this call. Confirm the point from a fresh RPC.
  let accepted, interrupted
  try { accepted = await drill.restore(...args) } catch (error) { interrupted = error }
  if (!interrupted && accepted !== true) throw Error('Restore refused')
  const observed = await drill.inspect(...args.slice(0, 4))
  if (observed !== args[4]) throw interrupted ?? Error('Restore not confirmed: ' + observed)
  return observed
}

async function main() {
  const [action, ...args] = process.argv.slice(2)
  const arity = new Map([['markEarly', 2], ['isolate', 1], ['capture', 2], ['manifest', 2], ['release', 2],
    ['inspect', 4], ['restore', 5]])
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
  if (!action || action === '--help') {
    console.log(usage)
  } else if (arity.get(action) !== args.length || !args.every((value, i) => {
    if (i === 2) return value === 'visitor' || value === 'matter'
    if (i === 4) return value === 'early' || value === 'clean'
    return uuid.test(value)
  }) || (args[2] === 'visitor' && (args[3] !== args[0] || args[4] === 'early'))) {
    console.error(usage)
    process.exitCode = 2
  } else {
    const dir = await mkdtemp(join(tmpdir(), 'prism-pitr-'))
    let proxy
    try {
      // Wrangler uses the account override when present; bind the operator to the same target as deployment.
      process.env.CLOUDFLARE_ACCOUNT_ID = account
      const configPath = join(dir, 'wrangler.json')
      await writeFile(configPath, JSON.stringify({ name: 'prismagent-pitr-operator', account_id: account,
        compatibility_date: '2026-11-26', services: [{ binding: 'DRILL', service: worker, entrypoint: 'PreviewRecovery', remote: true }] }))
      proxy = await getPlatformProxy({ configPath, persist: false, envFiles: [] })
      const result = await runDrill(proxy.env.DRILL, action, args)
      console.log(JSON.stringify({ target: worker, action, result }))
      if (result === null || result === false || result === 'unknown' || result === 'pending') process.exitCode = 1
    } finally {
      try { await proxy?.dispose() } finally { await rm(dir, { recursive: true, force: true }) }
    }
  }
}

if (import.meta.main) await main()
