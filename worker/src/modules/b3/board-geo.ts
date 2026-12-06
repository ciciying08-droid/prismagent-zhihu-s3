import type { GeoAnnotation, Matter } from '@prism/shared/domain/types'
import { ApiError } from '../../lib/errors'
import type { SqlExecutor } from '../../store/schema'
import { assertRevision, eventPatch, type CommandContext, type CommandResult } from '../b1/core/command'

const layers = [0, 1, 2, 3, 4]
const storedStatus = { 已认可: 'accepted', 有疑问: 'questioned', 待验证: 'to_verify' } as const
const displayedStatus = { accepted: '已认可', questioned: '有疑问', to_verify: '待验证' } as const

function visitedLayers(sql: SqlExecutor, matterId: string): number[] {
  return sql.exec('SELECT layer_index FROM strata_layer_visit WHERE matter_id=? ORDER BY explored_at, rowid', matterId)
    .toArray().map(row => Number(row.layer_index))
}

export function projectGeo(sql: SqlExecutor, matterId: string): Matter['geoV2'] {
  const progress = sql.exec('SELECT is_started,active_layer FROM strata_progress WHERE matter_id=?', matterId).toArray()[0]
  const explored = visitedLayers(sql, matterId)
  const rows = sql.exec('SELECT target_key,status,notes_json,impact,control,review_json,review_revision FROM strata_annotation WHERE matter_id=?', matterId).toArray()
  if (!progress?.is_started && !explored.length && !rows.length) return undefined
  const annotations = Object.fromEntries(rows.map(row => [String(row.target_key), {
    ...(row.review_json ? {review:JSON.parse(String(row.review_json)),reviewRevision:Number(row.review_revision)} : {}),
    ...(row.status ? { status: displayedStatus[row.status as keyof typeof displayedStatus] } : {}),
    notes: JSON.parse(String(row.notes_json)) as string[], impact: Number(row.impact), control: Number(row.control),
  }]))
  return { started: Boolean(progress?.is_started), explored, annotations,
    ...(progress?.active_layer != null ? { active: Number(progress.active_layer) } : {}) }
}

function annotate(sql: SqlExecutor, matterId: string, command: CommandContext['command'], now: number, expectedRevision?: number) {
  const key = String(command.key)
  if (key === 'decision-review' && 'review' in command) {
    const previous = sql.exec('SELECT review_json,review_revision FROM strata_annotation WHERE matter_id=? AND target_key=?',matterId,key).toArray()[0]
    const revision = Number(previous?.review_revision ?? 0)
    assertRevision(revision, expectedRevision, '复核内容')
    const patch = command.review as NonNullable<GeoAnnotation['review']>
    for(const id of Object.keys(patch.comparisons ?? {})) {
      if(!sql.exec('SELECT 1 FROM evidence WHERE matter_id=? AND evidence_id=?',matterId,id).toArray().length)
        throw new ApiError(404,'NOT_FOUND','找不到本事项的对照材料。')
    }
    const review = {...JSON.parse(String(previous?.review_json ?? '{}')), ...command.review as object}
    const serialized = JSON.stringify(review)
    if (new TextEncoder().encode(serialized).length > 128*1024) throw new ApiError(400,'INVALID_ARGUMENT','本事项的复核内容超过容量。')
    sql.exec(`INSERT INTO strata_annotation(matter_id,target_key,review_json,review_revision,updated_at) VALUES(?,?,?,?,?)
      ON CONFLICT(matter_id,target_key) DO UPDATE SET review_json=excluded.review_json,review_revision=excluded.review_revision,updated_at=excluded.updated_at`,
      matterId,key,serialized,revision+1,now)
    return
  }
  const target = /^([0-4]):([^:\s\0]+)$/u.exec(key)
  if (!target || [...key].length > 100) throw new ApiError(400, 'INVALID_ARGUMENT', '标注目标格式无效。', { field: 'key' })
  const [, layer, id] = target
  if (id !== 'layer') {
    const visible = layer === '1'
      ? sql.exec(`SELECT 1 FROM evidence e JOIN node_material nm USING(evidence_id) JOIN strata_node n USING(node_id)
          WHERE e.matter_id=? AND e.evidence_id=? AND n.matter_id=e.matter_id AND n.visibility='visible' AND n.status<>'irrelevant' LIMIT 1`, matterId, id)
      : sql.exec("SELECT 1 FROM strata_node WHERE matter_id=? AND node_id=? AND visibility='visible' AND status<>'irrelevant'", matterId, id)
    if (!visible.toArray().length) throw new ApiError(404, 'NOT_FOUND', '找不到标注目标。')
  }

  const fields = command as GeoAnnotation
  // SQLite column defaults represent unrated annotations. Only supplied fields replace an existing value.
  const prior = sql.exec('SELECT status,notes_json,impact,control FROM strata_annotation WHERE matter_id=? AND target_key=?', matterId, key).toArray()[0]
  sql.exec(`INSERT INTO strata_annotation(matter_id,target_key,status,notes_json,impact,control,updated_at) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(matter_id,target_key) DO UPDATE SET status=excluded.status,notes_json=excluded.notes_json,
      impact=excluded.impact,control=excluded.control,updated_at=excluded.updated_at`, matterId, key,
    fields.status === undefined ? prior?.status ?? null : storedStatus[fields.status],
    fields.notes === undefined ? prior?.notes_json ?? '[]' : JSON.stringify(fields.notes),
    fields.impact ?? prior?.impact ?? 0, fields.control ?? prior?.control ?? 0, now)
}

export function updateGeo({ sql, matterId: scope, command, now, expectedRevision }: CommandContext): CommandResult {
  const matterId = scope!
  if (command.type === 'geoAnnotate') annotate(sql, matterId, command, now, expectedRevision)
  else {
    const index = Number(command.index)
    if (command.type === 'geoBegin') {
      sql.exec(`INSERT INTO strata_progress(matter_id,is_started,active_layer,updated_at) VALUES(?,1,?,?)
        ON CONFLICT(matter_id) DO UPDATE SET is_started=1,active_layer=excluded.active_layer,updated_at=excluded.updated_at`, matterId, index, now)
    } else {
      sql.exec('INSERT OR IGNORE INTO strata_layer_visit(matter_id,layer_index,explored_at) VALUES(?,?,?)', matterId, index, now)
      if (command.excavated) {
        const visited = visitedLayers(sql, matterId)
        const remaining = layers.filter(layer => !visited.includes(layer))
        const next = remaining.find(layer => layer > index) ?? remaining[0] ?? null
        sql.exec(`INSERT INTO strata_progress(matter_id,is_started,active_layer,updated_at) VALUES(?,0,?,?)
          ON CONFLICT(matter_id) DO UPDATE SET active_layer=excluded.active_layer,updated_at=excluded.updated_at`, matterId, next, now)
      }
    }
  }
  sql.exec('UPDATE matter_state SET updated_at=? WHERE matter_id=?', now, matterId)
  return { data: {}, userCommit: true, events: [eventPatch({ geoV2: projectGeo(sql, matterId), updated: now })] }
}
