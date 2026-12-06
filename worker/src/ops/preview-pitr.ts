import { canonicalJson } from '../lib/json'
import { localRecoveryProof, type RecoveryProof } from './local-recovery'
import { currentBookmark, scheduleRestore } from './platform-bookmarks'

const WITNESS = 'preview-pitr:after-capture'
const EARLY = 'preview-pitr:early'
export type EarlyPoint = { objectId: string; nonce: string; bookmark: string; generation: number; at?: number }
export type RestoreTarget = { proof: RecoveryProof; early?: EarlyPoint }
export type RestoreStage = 'early' | 'clean'

export async function markEarly(ctx: DurableObjectState, generation: number) {
  const prior = ctx.storage.kv.get<{ generation: number; nonce: string }>(EARLY)
  const nonce = prior?.generation === generation ? prior.nonce : crypto.randomUUID()
  ctx.storage.kv.put(EARLY, { nonce, generation })
  return { objectId: ctx.id.toString(), nonce, bookmark: await currentBookmark(ctx.storage), at:Date.now() }
}

/** Store the witness after the bookmark. Its disappearance proves a rewind happened,
 * even if the application's retained content is identical before and after restarting. */
export async function platformProof(ctx: DurableObjectState, lock: string, capture: boolean) {
  const witness = ctx.storage.kv.get<RecoveryProof>(WITNESS)
  if (witness?.lock === lock) return capture ? witness : null
  if (witness) return null
  const proof = await localRecoveryProof(ctx.storage, ctx.id.toString(), lock, capture)
  if (!proof || !capture) return proof
  const recorded = { ...proof, bookmark: await currentBookmark(ctx.storage) }
  ctx.storage.kv.put(WITNESS, recorded)
  return recorded
}

export function sameProof(actual: RecoveryProof, captured: RecoveryProof) {
  const { bookmark: _, objectName: _name, ...expected } = captured
  const { objectName: _actualName, ...observed } = actual
  return canonicalJson(observed) === canonicalJson(expected)
}

export async function inspectTarget(ctx: DurableObjectState, target: RestoreTarget) {
  if (ctx.id.toString() !== target.proof.objectId || !target.proof.bookmark) return 'unknown'
  if (ctx.storage.kv.get(WITNESS)) return 'pending'
  const actual = await localRecoveryProof(ctx.storage, target.proof.objectId, target.proof.lock, false)
  if (actual) return sameProof(actual, target.proof) ? 'clean' : 'unknown'
  return target.early && ctx.storage.kv.get<{ nonce: string }>(EARLY)?.nonce === target.early.nonce ? 'early' : 'unknown'
}

// Obtain authority inside the object's input gate. A delayed early request cannot
// pass a clean restore or release and then apply its bookmark after access reopens.
export function restoreTarget(ctx: DurableObjectState, stage: RestoreStage, authorize: () => Promise<RestoreTarget | null>) {
  return ctx.blockConcurrencyWhile(async () => {
    const target = await authorize()
    if (!target || target.proof.objectId !== ctx.id.toString()) return false
    const bookmark = stage === 'clean' ? target.proof.bookmark : target.early?.bookmark
    if (!bookmark) return false
    if (await inspectTarget(ctx, target) === stage) return true
    await scheduleRestore(ctx, bookmark)
    return true
  })
}
