import { canonicalJson, sha256Hex } from '../lib/json'

const POINT_KEY = 'local-recovery:point'
type Point = { lock: string; at: number; nonce: string }
export type RecoveryProof = Point & { objectId: string; digest: string; bookmark?: string; objectName?: string }
export type RecoveryInventory = { proof: RecoveryProof; matterIds: string[] }
export type LocalRecoveryLock = { id: string; generation: number; startedAt: number; platform?: boolean; restoringClean?: boolean; proofs?: RecoveryProof[] }

/** Local point metadata is written by the object itself and travels with its data. */
export async function localRecoveryProof(storage: DurableObjectStorage, objectId: string, lock: string, capture: boolean) {
  const snapshot = storage.transactionSync(() => {
    let point = storage.kv.get<Point>(POINT_KEY)
    if (capture && point?.lock !== lock) {
      point = { lock, at: Date.now(), nonce: crypto.randomUUID() }
      storage.kv.put(POINT_KEY, point)
    }
    if (point?.lock !== lock) return
    const tables = storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY name").toArray()
    const rows = tables.map(({ name }) => {
      const table = '"' + String(name).replaceAll('"', '""') + '"'
      // Each table's row order is immaterial. The digest includes receipts, cursors, grants and versions.
      return [name, storage.sql.exec('SELECT * FROM ' + table).toArray().map(row => canonicalJson(row)).sort()]
    })
    return { point, data: canonicalJson({ rows, kv: [...storage.kv.list()] }) }
  })
  if (!snapshot) return null
  return { ...snapshot.point, objectId, digest: await sha256Hex(snapshot.data) }
}
