import { LAB_ROUTE_LIMIT } from '@prism/shared/domain/labConfig'
import { LEDGER_ROUTE_LABEL_MAX, type LabEntry, type LedgerRoute, type LedgerStatus } from '@prism/shared/domain/ledger'
import { ApiError } from '../../lib/errors'
import { uuidv7 } from '../../lib/ids'
import type { SqlExecutor } from '../../store/schema'
import { assertRevision, type CommandContext } from '../b1/core/command'
import { CURRENT_TOPIC } from '../b1/core/topic-revision'

export function readRoutes(sql: SqlExecutor, matterId: string) {
  return sql.exec(`SELECT r.*,l.route_id IS NOT NULL AS in_lab,r.topic_revision<${CURRENT_TOPIC} AS based_on_old_topic FROM matter_route r
    LEFT JOIN lab_route l USING(route_id) WHERE r.matter_id=? ORDER BY r.sort_order,r.route_id`, matterId).toArray()
}

export function routeEntry(routes: LedgerRoute[]): LabEntry {
  const eligible = routes.filter(r => r.status === 'accepted' && !r.basedOnOldTopic).sort((a,b) => Number(b.lean) - Number(a.lean))
  return {
    mode: eligible.length < 2 ? 'needMore' : eligible.length > LAB_ROUTE_LIMIT ? 'pick' : 'auto',
    routeIds: eligible.slice(0,LAB_ROUTE_LIMIT).map(r => r.id),
  }
}

export function projectRouteLedger(sql: SqlExecutor, matterId: string): LedgerRoute[] {
  return readRoutes(sql, matterId).map(r => ({
    id: String(r.route_id), label: String(r.label), status: r.status as LedgerStatus,
    origin: r.origin as LedgerRoute['origin'], lean: r.is_lean === 1, inLab: r.in_lab === 1, revision: Number(r.revision),
    ...(r.detail ? { detail: String(r.detail) } : {}), ...(r.quote ? { quote: String(r.quote) } : {}),
    ...(r.source_message_id ? { sourceMessageId: String(r.source_message_id) } : {}),
    ...(r.based_on_old_topic ? { basedOnOldTopic: true } : {}),
  }))
}

export function routeById(sql: SqlExecutor, matterId: string, id: unknown) {
  const route = sql.exec('SELECT * FROM matter_route WHERE matter_id=? AND route_id=?', matterId,id).toArray()[0]
  if (!route) throw new ApiError(404,'NOT_FOUND','路线不存在。')
  return route
}

interface RouteDraft {
  label: string
  detail?: string
  status: 'candidate' | 'accepted'
  origin: LedgerRoute['origin']
  quote?: string
  sourceMessageId?: string
}

export function putRoute(sql: SqlExecutor, matterId: string, now: number, draft: RouteDraft): string {
  const id = uuidv7(now)
  sql.exec(`INSERT INTO matter_route(route_id,matter_id,label,detail,status,origin,quote,source_message_id,
    topic_revision,sort_order,created_at,updated_at)
    SELECT ?,m.matter_id,?,?,?,?,?,?,m.topic_basis_revision,
      COALESCE((SELECT MAX(sort_order)+1 FROM matter_route WHERE matter_id=m.matter_id),0),?,?
    FROM matter_state m WHERE m.matter_id=?`, id,draft.label,draft.detail ?? null,draft.status,draft.origin,
    draft.quote ?? '',draft.sourceMessageId ?? null,now,now,matterId)
  return id
}

/** Strata owns the evidence links and revision history. The label is read from the route entity. */
export function syncRouteNodes(sql: SqlExecutor, matterId: string, now: number): void {
  for (const r of readRoutes(sql,matterId)) {
    if (r.status === 'withdrawn' || r.based_on_old_topic) continue
    if (sql.exec("SELECT 1 FROM strata_node WHERE matter_id=? AND route_id=? AND visibility='visible' AND status<>'irrelevant'",
      matterId,r.route_id).toArray().length) continue
    // Imported reference nodes keep their grant. A reference without a node cannot create an unscoped node.
    if (r.origin === 'reference') continue
    sql.exec(`INSERT INTO strata_node(node_id,matter_id,route_id,layer,kind,depth,origin,said,text,quote,status,visibility,
      is_lean,source_message_id,created_at,updated_at)
      VALUES(?,?,?,'claim','route',?,?,'route','路线',?,?,'visible',?,?,?,?)`,uuidv7(now),matterId,r.route_id,
      r.origin === 'user' ? 'surface' : 'middle', r.origin,r.quote,r.status,r.is_lean,r.source_message_id,now,now)
  }
}

export function updateRoute(context: CommandContext): { id: string; revision: number } {
  const {sql, command, now, expectedRevision} = context, matterId = context.matterId!
  const op = String(command.op)
  const label = String(command.label ?? '').trim()
  if ((op === 'add' || op === 'rename') && (!label || [...label].length > LEDGER_ROUTE_LABEL_MAX || label.includes('\0'))) {
    throw new ApiError(400,'INVALID_ARGUMENT','路线短名须为 1–16 字。',{field:'label'})
  }
  if (typeof command.detail === 'string' && command.detail.includes('\0'))
    throw new ApiError(400,'INVALID_ARGUMENT','路线原句不能含空字符。',{field:'detail'})
  if (op === 'add') {
    assertRevision(0,expectedRevision,'路线')
    const duplicate = sql.exec(`SELECT route_id,revision FROM matter_route WHERE matter_id=? AND topic_revision>=${CURRENT_TOPIC} AND status='accepted' AND label=?
      ORDER BY sort_order,route_id LIMIT 1`,matterId,label).toArray()[0]
    if (duplicate) return {id:String(duplicate.route_id),revision:Number(duplicate.revision)}
    return { id: putRoute(sql,matterId,now,{ label, detail: command.detail as string | undefined, status:'accepted', origin:'user' }),revision:1 }
  }

  const route = routeById(sql,matterId,command.id), id = String(route.route_id), revision = Number(route.revision)
  assertRevision(revision,expectedRevision,'路线')
  if (op === 'rename' && route.status !== 'withdrawn') {
    const detail = command.detail === undefined ? route.detail : String(command.detail).trim() || null
    if (label === route.label && detail === route.detail) return { id, revision }
    sql.exec('UPDATE matter_route SET label=?,detail=?,revision=revision+1,updated_at=? WHERE route_id=?',label,detail,now,id)
    sql.exec(`UPDATE strata_node SET revision=revision+1,updated_at=?
      WHERE matter_id=? AND route_id=? AND visibility='visible' AND status<>'irrelevant'`,now,matterId,id)
  } else if (op === 'accept' && route.status === 'candidate') {
    sql.exec("UPDATE matter_route SET status='accepted',revision=revision+1,updated_at=? WHERE route_id=?",now,id)
    sql.exec("UPDATE strata_node SET status='accepted',is_explicit=1,updated_at=? WHERE route_id=? AND status='candidate'",now,id)
  } else if (op === 'reject' && route.status === 'candidate' || op === 'withdraw' && route.status === 'accepted') {
    sql.exec("UPDATE matter_route SET status='withdrawn',is_lean=0,withdrawn_at=?,revision=revision+1,updated_at=? WHERE route_id=?",now,now,id)
    sql.exec("UPDATE strata_node SET status='irrelevant',is_picked=0,revision=revision+1,updated_at=? WHERE route_id=? AND status<>'irrelevant'",now,id)
    sql.exec('DELETE FROM lab_route WHERE route_id=?',id)
    sql.exec(`UPDATE matter_state SET lab_ready=0 WHERE matter_id=?
      AND (SELECT COUNT(*) FROM lab_route WHERE matter_id=?)<2`,matterId,matterId)
  } else if (op === 'lean' && route.status === 'accepted') {
    if (Number(route.topic_revision) < Number(sql.exec('SELECT topic_basis_revision FROM matter_state WHERE matter_id=?',matterId).one().topic_basis_revision))
      throw new ApiError(422,'RULE_VIOLATION','请选择当前题目的路线。',{reason:'old_topic'})
    if (route.is_lean) return { id, revision }
    sql.exec(`UPDATE matter_route SET is_lean=0,updated_at=? WHERE matter_id=? AND topic_revision>=${CURRENT_TOPIC} AND is_lean=1`,now,matterId)
    sql.exec('UPDATE matter_route SET is_lean=1,updated_at=? WHERE route_id=?',now,id)
    return { id, revision }
  } else {
    throw new ApiError(422,'RULE_VIOLATION','当前路线状态不支持该操作。',{reason:'route_status'})
  }
  return { id, revision: revision+1 }
}
