import { ApiError } from '../../../lib/errors'
import type { SqlExecutor } from '../../../store/schema'

type Row = Record<string, unknown>

const rows = (sql: SqlExecutor, query: string, ...bindings: unknown[]): Row[] => sql.exec(query, ...bindings).toArray()

function lowerCamel(key: string): string {
  return key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())
}

function camelRow(row: Row): Row {
  const result: Row = {}
  for (const [key, value] of Object.entries(row)) result[lowerCamel(key)] = value
  return result
}

/** 04 §2.2：事项级业务表按表分组导出；内部事件/幂等/生成/作业/授权表不导出。 */
const MATTER_TABLES: ReadonlyArray<readonly [string, string]> = [
  ['message', 'messages'],
  ['checklist_item', 'checklist'],
  ['profile_snapshot', 'profileSnapshots'],
  ['material_source', 'sources'],
  ['evidence', 'evidence'],
  ['evidence_relation', 'relations'],
  ['strata_progress', 'progress'],
  ['strata_layer_visit', 'layerVisits'],
  ['strata_annotation', 'annotations'],
  ['matter_route', 'routeLedger'],
  ['lab_condition', 'conditions'],
  ['lab_reason', 'reasons'],
  ['lab_variable', 'variables'],
  ['lab_candidate', 'candidates'],
  ['history_reference', 'references'],
  ['scenario_snapshot', 'snapshots'],
  ['fact_correction', 'corrections'],
  ['pending_change', 'pendingChanges'],
]

export function exportMatter(sql: SqlExecutor, matterId: string): Row {
  const state = rows(sql, 'SELECT * FROM matter_state WHERE matter_id = ?', matterId)[0]
  if (!state) throw new ApiError(404, 'NOT_FOUND', '事项不存在。')
  const { lab_setup_json: _, ...fields } = state
  const result: Row = { state: camelRow(fields) }
  for (const [table, key] of MATTER_TABLES) {
    result[key] = rows(sql, `SELECT * FROM ${table} WHERE matter_id = ?`, matterId).map(row => {
      if (table !== 'strata_annotation') return camelRow(row)
      const { review_json, review_revision, ...annotation } = row
      return { ...camelRow(annotation), ...(review_json ? {
        review: JSON.parse(String(review_json)), reviewRevision: Number(review_revision),
      } : {}) }
    })
  }
  result.nodes = rows(sql, `SELECT n.*, r.label AS route_label FROM strata_node n
    LEFT JOIN matter_route r ON r.route_id = n.route_id AND r.matter_id = n.matter_id
    WHERE n.matter_id = ?`, matterId).map(({ route_label, ...node }) =>
    camelRow({ ...node, text: route_label ?? node.text }))
  result.routes = rows(sql, `SELECT l.*, r.label AS text FROM lab_route l
    JOIN matter_route r ON r.route_id = l.route_id AND r.matter_id = l.matter_id
    WHERE l.matter_id = ?`, matterId).map(camelRow)
  result.nodeBasis = rows(sql, `SELECT b.* FROM node_basis b
    JOIN strata_node n ON n.node_id = b.node_id WHERE n.matter_id = ?`, matterId).map(camelRow)
  result.nodeMaterials = rows(sql, `SELECT nm.* FROM node_material nm
    JOIN strata_node n ON n.node_id = nm.node_id WHERE n.matter_id = ?`, matterId).map(camelRow)
  result.conditionEffects = rows(sql,`SELECT e.* FROM condition_effect e JOIN lab_condition c USING(condition_id)
    WHERE c.matter_id=?`,matterId).map(camelRow)
  result.reasonConditions = rows(sql, `SELECT rc.* FROM reason_condition rc
    JOIN lab_reason r ON r.reason_id = rc.reason_id WHERE r.matter_id = ?`, matterId).map(camelRow)
  result.snapshotReferences = rows(sql, `SELECT r.* FROM snapshot_reference r
    JOIN scenario_snapshot s ON s.snapshot_id = r.snapshot_id
    WHERE s.matter_id = ?`, matterId).map(camelRow)
  return result
}

/** Validate the directory and live reference scopes after the final cross-object read. */
export function canExportMatter(sql: SqlExecutor, userId: string, data: Row): boolean {
  const matterId = (data.state as Row).matterId
  const visible = sql.exec(`SELECT 1 FROM matter WHERE user_id=? AND matter_id=? AND deleted_at IS NULL
    AND (is_saved=1 OR expires_at>?)`, userId, matterId, Date.now()).toArray().length
  if (!visible) return false
  for (const ref of data.references as Row[]) {
    if (ref.status !== 'active') continue
    const grant = sql.exec(`SELECT a.scope_json FROM authorization_record a JOIN judgment_version v USING(version_id, user_id, judgment_id)
      WHERE a.user_id=? AND a.matter_id=? AND a.authorization_id=? AND a.version_id=? AND a.judgment_id=?
      AND a.purpose='exploration_context' AND a.status='authorized'`,
      userId, matterId, ref.authorizationId, ref.versionId, ref.judgmentId).toArray()[0]
    if (!grant) return false
    const scope = JSON.parse(String(grant.scope_json)), copy = JSON.parse(String(ref.scopeJson))
    if ((copy.reasons?.length && scope.reasons !== true) || (copy.conditions?.length && scope.conditions !== true)) return false
  }
  return true
}

export function exportVisitor(sql: SqlExecutor, userId: string, matters: Row[]): Row {
  const profiles = rows(sql, 'SELECT * FROM profile WHERE user_id = ? ORDER BY created_at, profile_id', userId).map(camelRow)
  const profileRevisions = rows(sql, `SELECT r.* FROM profile_revision r
    JOIN profile p ON p.profile_id = r.profile_id
    WHERE p.user_id = ? ORDER BY r.profile_id, r.revision_number`, userId).map(camelRow)
  const versions = rows(sql, 'SELECT * FROM judgment_version WHERE user_id = ? ORDER BY saved_at, version_id', userId).map(camelRow)
  const reflections = rows(sql, 'SELECT * FROM reflection WHERE user_id = ? ORDER BY created_at, reflection_id', userId).map(camelRow)
  const experiments = rows(sql, 'SELECT * FROM experiment_archive WHERE user_id = ? ORDER BY archived_at, archive_id', userId).map(camelRow)
  return {
    format: 'PrismAgent.export',
    schemaVersion: 1,
    exportedAt: Date.now(),
    userId,
    profiles,
    profileRevisions,
    matters,
    versions,
    reflections,
    experiments,
  }
}
