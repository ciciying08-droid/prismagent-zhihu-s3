import { LAB_CONDITION_LIMIT, LAB_ROUTE_LIMIT } from '@prism/shared/domain/labConfig'
import type { Note } from '@prism/shared/domain/types'
import { ApiError } from '../../lib/errors'
import { uuidv7 } from '../../lib/ids'
import type { SqlExecutor } from '../../store/schema'
import { assertRevision, eventPatch, type CommandContext, type CommandResult } from '../b1/core/command'
import { projectKnown, projectLabCandidates, projectLabInputs } from '../b1/core/projection'
import { projectGeo } from '../b3/board-geo'
import { addVariable } from './controls'
import { associatedRoute, insertLabReason, reasonEdges, reasonSources, seedReasonConditions } from './reason-routes'
import { routeById } from './route-ledger'
import { sampleMetrics } from './sample-metrics'
import { setLabValue } from './values'
import { topicBasis, CURRENT_TOPIC, currentTopicRevision } from '../b1/core/topic-revision'

type Row = Record<string, unknown>
type Kv = DurableObjectStorage['kv']

export function configuredConditionKey(id: string) {
  return 'lab:configured-condition:' + id
}

function seedLabReasons(sql: SqlExecutor, matterId: string, routes: Note[], nodes: Row[], now: number,
  admitted: Map<string, number | null>, routeSources: Map<string, string>) {
  const known = projectKnown(sql, matterId)
  const edges = reasonEdges(sql, matterId)
  const existing = sql.exec(`SELECT * FROM lab_reason WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC}`, matterId).toArray()
  const usedNodes = new Set(existing.map(r => r.node_id))
  const { picked, ownNode, sources } = reasonSources(nodes, new Set(admitted.keys()), known.reason)
  for (const reason of existing) {
    // A rewritten reason waits for the user to choose its route again.
    if (reason.status !== 'active' || reason.route_id !== null || reason.source_message_id || !reason.node_id || Number(reason.revision) > 1) continue
    const route = associatedRoute(reason.node_id, edges, routes, routeSources)
    if (route) sql.exec('UPDATE lab_reason SET route_id=?,updated_at=? WHERE reason_id=?', route, now, reason.reason_id)
  }
  for (const node of sources) {
    if (usedNodes.has(node.node_id)) continue
    const route = associatedRoute(node.node_id, edges, routes, routeSources)
    existing.push(insertLabReason(sql,matterId,now,route,node))
  }
  if (known.reason && !ownNode && !existing.some(r => r.origin === 'user' && (r.source_message_id || r.text === known.reason && !r.node_id))) {
    insertLabReason(sql,matterId,now,null,undefined,known.reason)
  }
  const alreadyLinked = new Set(sql.exec(`SELECT DISTINCT l.reason_id FROM reason_condition l JOIN lab_reason r USING(reason_id)
    WHERE r.matter_id=?`, matterId).toArray().map(row => row.reason_id))
  for (const reason of existing) {
    if (reason.status !== 'active' || reason.revision !== 1 || reason.check_kind || alreadyLinked.has(reason.reason_id)) continue
    const source = reason.node_id ?? (reason.text === known.reason ? ownNode?.node_id : undefined)
    if (!source) continue
    seedReasonConditions(sql,reason.reason_id,source,picked,edges,admitted)
  }
}

export function configureLab(context: CommandContext, kv: Kv): CommandResult {
  const { sql, command, matterId, expectedRevision } = context
  const actual = Number(sql.exec('SELECT seq_high FROM matter_state WHERE matter_id=?',matterId!).one().seq_high)
  assertRevision(actual,expectedRevision,'当前事项')
  const conditions = (command.conditionIds as string[] | undefined) ?? sql.exec(
    `SELECT condition_id FROM lab_condition WHERE matter_id=? AND in_lab=1 AND topic_revision=${CURRENT_TOPIC} ORDER BY sort_order,condition_id`,matterId!,
  ).toArray().map(c => String(c.condition_id))
  return setLabMembers(context, kv, command.routeIds as string[], conditions)
}

export function setLabMembers(context: CommandContext, kv: Kv, routeIds: string[], conditionIds: string[], fromBoard = false): CommandResult {
  const { sql, now } = context, matterId = context.matterId!
  const basis = currentTopicRevision(sql,matterId)
  if (routeIds.length < 2 || routeIds.length > LAB_ROUTE_LIMIT) {
    throw new ApiError(422,'RULE_VIOLATION','岔路需要 2–3 条路线，请补齐后再开始比较。',{reason:'route_count'})
  }
  if (conditionIds.length > LAB_CONDITION_LIMIT) {
    throw new ApiError(422,'RULE_VIOLATION','最多可同时比较八个条件。',{reason:'condition_limit'})
  }
  const routes = routeIds.map(id => {
    const route = routeById(sql,matterId,id)
    if (route.status !== 'accepted' || Number(route.topic_revision) < basis)
      throw new ApiError(422,'RULE_VIOLATION','请先认可这条路线。',{reason:'route_status'})
    return {id,text:String(route.label)}
  })
  const conditions = conditionIds.map(id => {
    const entry = sql.exec('SELECT * FROM lab_condition WHERE matter_id=? AND condition_id=?',matterId,id).toArray()[0]
    if (!entry) throw new ApiError(404,'NOT_FOUND','条件不存在。')
    if (entry.status === 'withdrawn' || Number(entry.topic_revision) < basis)
      throw new ApiError(422,'RULE_VIOLATION','该条件当前不可带入。',{reason:'condition_status'})
    return entry
  })
  const nodes = sql.exec(`SELECT * FROM strata_node WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC}
    AND visibility='visible' AND status<>'irrelevant'`,matterId).toArray()
  const routeSources = new Map(nodes.filter(n=>n.route_id).map(n=>[String(n.route_id),String(n.node_id)]))

  sql.exec('DELETE FROM lab_route WHERE matter_id=? AND route_id NOT IN (SELECT value FROM json_each(?))',matterId,JSON.stringify(routeIds))
  for (const [index,id] of routeIds.entries()) {
    sql.exec(`INSERT INTO lab_route(route_id,matter_id,sort_order,is_carried,created_at,updated_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(route_id) DO UPDATE SET sort_order=excluded.sort_order,
      is_carried=MAX(lab_route.is_carried,excluded.is_carried),updated_at=excluded.updated_at`,id,matterId,index,Number(fromBoard),now,now)
  }
  sql.exec(`UPDATE lab_condition SET in_lab=0,is_carried=0,updated_at=?
    WHERE matter_id=? AND in_lab=1 AND condition_id NOT IN (SELECT value FROM json_each(?))`, now,matterId,JSON.stringify(conditionIds))
  const admitted = new Map<string, number | null>()
  for (const [index,condition] of conditions.entries()) {
    const id = String(condition.condition_id), key = configuredConditionKey(id)
    const initialized = condition.in_lab === 1 || condition.baseline_value !== null || kv.get(key)
    const current = initialized ? condition.current_value : condition.current_value ?? condition.verified_value ?? (fromBoard ? null : 0)
    const baseline = initialized ? condition.baseline_value : current
    admitted.set(id,0)
    const carried = fromBoard && nodes.some(n=>n.is_picked && n.condition_id===id)
    sql.exec(`UPDATE lab_condition SET in_lab=1,is_carried=MAX(is_carried,?),sort_order=?,current_value=?,baseline_value=?,
      status='accepted',revision=revision+(status='candidate'),updated_at=? WHERE condition_id=?`,Number(carried),index,current,baseline,now,id)
    kv.put(key,true)
  }
  seedLabReasons(sql,matterId,routes,nodes,now,admitted,routeSources)
  sql.exec('UPDATE matter_state SET lab_ready=1,lab_topic_revision=topic_basis_revision,updated_at=? WHERE matter_id=?',now,matterId)
  const metrics = sampleMetrics(sql, matterId)
  for (const [i, metric] of metrics.entries()) {
    if (sql.exec(`SELECT 1 FROM lab_variable WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND origin='metric' AND metric_key=?`, matterId, metric.id).toArray().length) continue
    const fixed = metric.fixed === undefined ? null : JSON.stringify(metric.fixed)
    sql.exec(`INSERT INTO lab_variable(variable_id,matter_id,origin,metric_key,label,kind,hint,spec_json,current_value_json,
      baseline_value_json,fixed_value_json,sort_order,created_at,updated_at) VALUES(?,?,'metric',?,?,'number',?,?,?,?,?,?,?,?)`,
      uuidv7(now), matterId, metric.id, metric.label, metric.hint, JSON.stringify({ min: metric.min, max: metric.max, step: 1, unit: '周' }),
      fixed, fixed, fixed, i, now, now)
  }
  const editor = projectGeo(sql, matterId)?.annotations['decision-review']?.review
  const applyReview = editor && (editor.stagedVariables?.length || editor.metricDraft)
  if (applyReview) {
    const selected = new Set(routeIds)
    const sourceRoutes = new Map(nodes.filter(n=>n.route_id).map(n=>[String(n.node_id),String(n.route_id)]))
    for (const draft of editor.stagedVariables ?? []) {
      const { draftId: _, rule, ...fields } = draft
      const spec = {...fields, ...(rule ? {rule:{...rule,routeIds:rule.routeIds.map(id=>sourceRoutes.get(id) ?? id).filter(id=>selected.has(id))}} : {})}
      addVariable({...context, command:{type:'labAdd', spec}})
    }
    for (const [key,value] of Object.entries(editor.metricDraft ?? {})) {
      const id = 'metric/' + key
      if (metrics.some(metric => metric.id === key) && (!editor.metricIds || editor.metricIds.includes(id))) setLabValue({...context,command:{type:'labValue',id,value}})
    }
    sql.exec(`UPDATE strata_annotation SET review_json=json_remove(review_json,'$.stagedVariables','$.metricDraft'),
      review_revision=review_revision+1,updated_at=? WHERE matter_id=? AND target_key='decision-review'`,now,matterId)
  }
  const { scenario: _, references: __, ...inputs } = projectLabInputs(sql,matterId)
  return { data:{}, userCommit:true, events:[eventPatch({ ...inputs, updated:now,
    topicBasis:topicBasis(sql.exec('SELECT * FROM matter_state WHERE matter_id=?',matterId).one()), labCandidates:projectLabCandidates(sql,matterId),
    ...(applyReview ? {geoV2:projectGeo(sql,matterId)} : {}) })] }
}
