import type { Note, Pin, Reference } from '@prism/shared/domain/types'
import type { SqlExecutor } from '../../store/schema'

interface SnapshotReference {
  id: string
  versionId: string
  status: 'active' | 'revoked'
}

/** Called inside an authorized matter read or transaction. Reference state is current; the saved scenario is immutable. */
export function readFrozenSnapshots(sql: SqlExecutor, matterId: string, snapshotId?: string) {
  const filter = snapshotId === undefined ? '' : ' AND s.snapshot_id=?'
  const bindings = snapshotId === undefined ? [matterId] : [matterId, snapshotId]
  const links = new Map<string, SnapshotReference[]>()
  for (const row of sql.exec(`SELECT s.snapshot_id,r.reference_id,r.version_id,r.status FROM scenario_snapshot s
    JOIN snapshot_reference sr ON sr.snapshot_id=s.snapshot_id
    JOIN history_reference r ON r.reference_id=sr.reference_id AND r.matter_id=s.matter_id
    WHERE s.matter_id=?` + filter + ' ORDER BY r.reference_id', ...bindings).toArray()) {
    const id = String(row.snapshot_id)
    if (!links.has(id)) links.set(id, [])
    links.get(id)!.push({ id: String(row.reference_id), versionId: String(row.version_id),
      status: row.status === 'active' ? 'active' : 'revoked' })
  }
  return sql.exec('SELECT s.* FROM scenario_snapshot s WHERE s.matter_id=?' + filter +
    ' ORDER BY s.created_at,s.snapshot_id', ...bindings).toArray().map(row => {
    if (row.snapshot_schema_version !== 1) throw Error('unsupported scenario snapshot version')
    const saved = JSON.parse(String(row.snapshot_json)) as Pin
    if (!Array.isArray(saved.conditions) || !Array.isArray(saved.results) || !saved.values || typeof saved.values !== 'object') {
      throw Error('invalid scenario snapshot')
    }
    const id = String(row.snapshot_id)
    const references = links.get(id) ?? []
    const explanation = row.explanation_json ? JSON.parse(String(row.explanation_json)).text : undefined
    const pin: Pin = { id, time: Number(row.created_at), conditions: saved.conditions, results: saved.results, values: saved.values,
      refs: references.map(r => r.id), plans: saved.plans, metrics: saved.metrics, routes: saved.routes,
      reasonRules: saved.reasonRules, reasonOptions: saved.reasonOptions, topic: saved.topic, variables: saved.variables,
      controlValues: saved.controlValues, review: saved.review,
      ...(typeof row.name === 'string' ? { name: row.name } : {}),
      ...(typeof row.base_snapshot_id === 'string' ? { base: row.base_snapshot_id } : {}),
      ...(typeof explanation === 'string' ? { explanation } : {}),
    }
    return { pin, references, explanationStatus: String(row.explanation_status) }
  })
}

function scopeNotes(value: unknown): Note[] {
  if (!Array.isArray(value)) return []
  return value.flatMap(item => item && typeof item.id === 'string' && typeof item.text === 'string'
    ? [{ id: item.id, text: item.text }] : [])
}

export function readActiveReferences(sql: SqlExecutor, matterId: string): Reference[] {
  return sql.exec(`SELECT reference_id,version_id,label,scope_json FROM history_reference
    WHERE matter_id=? AND status='active' ORDER BY referenced_at,reference_id`, matterId).toArray().map(row => {
    const scope = JSON.parse(String(row.scope_json))
    return { id: String(row.reference_id), version: String(row.version_id), label: String(row.label),
      reasons: scopeNotes(scope.reasons), conditions: scopeNotes(scope.conditions) }
  })
}
