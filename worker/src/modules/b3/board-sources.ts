import { createHash } from 'node:crypto'
import type { ContextBlock } from '../../ai/assemble'
import type { Env } from '../../env'
import type { VisitorDO } from '../../do/visitor'
import type { SqlExecutor } from '../../store/schema'
import type { SourceGrant } from '../b5/scenario'

type KV = DurableObjectStorage['kv']
type ProfileSource = { id: string; revision: number; selectedAt: number; digest: string }
type ReferenceSource = { referenceId: string; grant: SourceGrant; reasonsDigest?: string; conditionsDigest?: string }
export interface BoardSourceGuard {
  matterId: string
  profiles: ProfileSource[]
  references: ReferenceSource[]
}

export const emptyBoardSources = (matterId: string): BoardSourceGuard => ({ matterId, profiles: [], references: [] })
export const boardSourcesKey = (runId: string) => 'board:sources:run:' + runId
const lineageKey = (taskId: string) => 'board:sources:task:' + taskId
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const protectedSources = (guard: BoardSourceGuard) => Boolean(guard.profiles.length || guard.references.length)

function ownerOf(sql: SqlExecutor, env: Env, matterId: string) {
  const owner = sql.exec('SELECT user_id FROM matter_state WHERE matter_id=?', matterId).toArray()[0]
  return owner ? (env.VISITORS as DurableObjectNamespace<VisitorDO>).getByName(String(owner.user_id)) : undefined
}

function profileRows(sql: SqlExecutor, matterId: string) {
  return sql.exec('SELECT profile_id,profile_revision_number,selected_at,category,text FROM profile_snapshot WHERE matter_id=? ORDER BY selected_at,profile_id', matterId).toArray()
}

function profileSource(row: Record<string, unknown>): ProfileSource {
  return { id: String(row.profile_id), revision: Number(row.profile_revision_number), selectedAt: Number(row.selected_at),
    digest: digest(JSON.stringify([row.category, row.text])) }
}

function notes(json: unknown): string[] {
  const rows: unknown = JSON.parse(String(json ?? '[]'))
  if (!Array.isArray(rows)) return []
  return rows.flatMap(item => item && typeof item.text === 'string' && item.text.trim() ? [item.text] : [])
}

// Only selected fields of an active immutable reference may leave the SQL store.
function referenceFields(sql: SqlExecutor, matterId: string, referenceId: string, grant: SourceGrant) {
  const row = sql.exec(`SELECT CASE WHEN ? THEN json_extract(scope_json,'$.reasons') END AS reasons,
    CASE WHEN ? THEN json_extract(scope_json,'$.conditions') END AS conditions FROM history_reference
    WHERE matter_id=? AND reference_id=? AND authorization_id=? AND version_id=? AND judgment_id=? AND status='active'`,
  Number(grant.reasons), Number(grant.conditions), matterId, referenceId, grant.id, grant.version, grant.judgment).toArray()[0]
  if (!row) return
  return { ...(grant.reasons ? { reasons: notes(row.reasons) } : {}), ...(grant.conditions ? { conditions: notes(row.conditions) } : {}) }
}

/** Executed inside VisitorDO so a group of references costs one cross-object round trip. */
export function approvedBoardGrants(grants: SourceGrant[], check: (grant: SourceGrant) => boolean): SourceGrant[] {
  return grants.flatMap(grant => {
    if (!grant.reasons && !grant.conditions) return []
    if (check(grant)) return [grant]
    if (!grant.reasons || !grant.conditions) return []
    const reasons = check({ ...grant, conditions: false }), conditions = check({ ...grant, reasons: false })
    return reasons || conditions ? [{ ...grant, reasons, conditions }] : []
  })
}

function checkMatterAccess(owner: DurableObjectStub<VisitorDO>, matterId: string) {
  return owner.fetch(new Request('https://visitor/authorize', { method: 'POST', body: JSON.stringify({ matterId }) }))
}

export async function selectBoardSources(sql: SqlExecutor, env: Env, matterId: string): Promise<BoardSourceGuard> {
  const guard = emptyBoardSources(matterId)
  const owner = ownerOf(sql, env, matterId)
  if (!owner || !(await checkMatterAccess(owner, matterId)).ok) return guard
  const rows = sql.exec(`SELECT reference_id,authorization_id,judgment_id,version_id,
    json_array_length(scope_json,'$.reasons') AS reasons,json_array_length(scope_json,'$.conditions') AS conditions
    FROM history_reference WHERE matter_id=? AND status='active' ORDER BY referenced_at,reference_id`, matterId).toArray()
  const requested = rows.map(row => ({ id: String(row.authorization_id), judgment: String(row.judgment_id), version: String(row.version_id),
    reasons: Number(row.reasons) > 0, conditions: Number(row.conditions) > 0 }))
  const permitted = rows.length ? await owner.boardGrants(matterId, requested) : []
  const byId = new Map(permitted.map(grant => [grant.id, grant]))
  for (const row of rows) {
    const grant = byId.get(String(row.authorization_id))
    if (!grant || grant.judgment !== row.judgment_id || grant.version !== row.version_id) continue
    const referenceId = String(row.reference_id)
    const fields = referenceFields(sql, matterId, referenceId, grant)
    if (fields) guard.references.push({ referenceId, grant,
      ...(fields.reasons ? { reasonsDigest: digest(JSON.stringify(fields.reasons)) } : {}),
      ...(fields.conditions ? { conditionsDigest: digest(JSON.stringify(fields.conditions)) } : {}) })
  }
  guard.profiles = profileRows(sql, matterId).map(profileSource)
  return guard
}

/** Re-read the selected fields at the synchronous write boundary. Never persist their contents with the guard. */
export function privateBoardBlocks(sql: SqlExecutor, guard: BoardSourceGuard): ContextBlock[] | undefined {
  const blocks: ContextBlock[] = []
  if (guard.profiles.length) {
    const profiles = new Map(profileRows(sql, guard.matterId).map(row => [row.profile_id, row]))
    for (const profile of guard.profiles) {
      const row = profiles.get(profile.id)
      if (!row || row.profile_revision_number !== profile.revision || row.selected_at !== profile.selectedAt || profileSource(row).digest !== profile.digest) return
      blocks.push({ tag: 'profile', id: profile.id, attrs: { category: String(row.category) }, text: String(row.text) })
    }
  }
  for (const source of guard.references) {
    const fields = referenceFields(sql, guard.matterId, source.referenceId, source.grant)
    if (!fields || (source.grant.reasons && digest(JSON.stringify(fields.reasons)) !== source.reasonsDigest)
      || (source.grant.conditions && digest(JSON.stringify(fields.conditions)) !== source.conditionsDigest)) return
    blocks.push({ tag: 'reference', id: source.referenceId, attrs: { version: source.grant.version }, text: JSON.stringify(fields) })
  }
  return blocks
}

export function boardSourcesCurrent(sql: SqlExecutor, guard: BoardSourceGuard) {
  return privateBoardBlocks(sql, guard) !== undefined
}

export async function boardSourcesAllowed(sql: SqlExecutor, env: Env, guard: BoardSourceGuard) {
  const owner = ownerOf(sql, env, guard.matterId)
  if (!owner) return false
  const access = await checkMatterAccess(owner, guard.matterId)
  if (!access.ok) return false
  if (guard.references.length && !await owner.explorationAllowed(guard.matterId, guard.references.map(source => source.grant))) return false
  return boardSourcesCurrent(sql, guard)
}

export async function boardRunAllowed(sql: SqlExecutor, kv: KV, env: Env, matterId: string, runId: string, inputDigest: string) {
  const current = () => !kv.get('purging') && sql.exec(`SELECT 1 FROM gen_run r JOIN gen_task t USING(task_id)
    JOIN matter_state m ON m.matter_id=t.matter_id AND m.user_id=t.user_id WHERE m.matter_id=? AND r.run_id=?
    AND ((t.call_kind='A3' AND t.purpose='board_nodes') OR (t.call_kind='A4' AND t.purpose='blind_review'))
    AND t.input_digest=? AND t.status='running' AND r.status='running' AND r.attempt=t.attempt_count AND t.deadline_at>?`,
    matterId, runId, inputDigest, Date.now()).toArray().length > 0
  const guard = kv.get<BoardSourceGuard>(boardSourcesKey(runId))
  return Boolean(guard && guard.matterId === matterId && current() && await boardSourcesAllowed(sql,env,guard) && current())
}

/** A3 has no per-output history citation. Treat every node of a protected attempt as depending on all of its inputs. */
export function rememberBoardSources(kv: KV, taskId: string, guard: BoardSourceGuard) {
  if (!protectedSources(guard)) return
  const key = lineageKey(taskId)
  const previous = kv.get<BoardSourceGuard[]>(key) ?? []
  if (!previous.some(old => JSON.stringify(old) === JSON.stringify(guard))) kv.put(key, [...previous, guard])
}

export function rememberNodeSources(kv: KV, taskId: string, nodeId: string, guard: BoardSourceGuard) {
  const key = 'board:sources:node:' + nodeId
  if (!protectedSources(guard)) { kv.put(key, -1); return }
  rememberBoardSources(kv,taskId,guard)
  const lineage = kv.get<BoardSourceGuard[]>(lineageKey(taskId))!
  kv.put(key, lineage.findIndex(record => JSON.stringify(record) === JSON.stringify(guard)))
}

export function boardNodeAllowed(kv: KV | undefined, producer: unknown, current: BoardSourceGuard, nodeId: unknown) {
  if (!producer || !kv) return true
  const lineage = kv.get<BoardSourceGuard[]>(lineageKey(String(producer))) ?? []
  const index = kv.get<number>('board:sources:node:' + nodeId)
  if (index === -1) return true
  if (index !== undefined && !lineage[index]) return false
  const sources = index === undefined ? lineage : [lineage[index]]
  const stillHasProfile = (p: ProfileSource) => current.profiles.some(now =>
    now.id === p.id && now.revision === p.revision && now.selectedAt === p.selectedAt && now.digest === p.digest)
  const stillHasReference = (r: ReferenceSource) => current.references.some(now =>
    now.referenceId === r.referenceId && now.grant.id === r.grant.id && now.grant.version === r.grant.version &&
    now.grant.judgment === r.grant.judgment && (!r.grant.reasons || now.grant.reasons && r.reasonsDigest === now.reasonsDigest) &&
    (!r.grant.conditions || now.grant.conditions && r.conditionsDigest === now.conditionsDigest))
  return sources.every(old => old.matterId === current.matterId && old.profiles.every(stillHasProfile) && old.references.every(stillHasReference))
}
