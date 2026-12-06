import type { Note } from '@prism/shared/domain/types'
import { ApiError } from '../../lib/errors'
import { uuidv7 } from '../../lib/ids'
import type { SqlExecutor } from '../../store/schema'

type Row = Record<string, unknown>

export function reasonEdges(sql: SqlExecutor, matterId: string) {
  return sql.exec(`SELECT b.* FROM node_basis b JOIN strata_node n ON n.node_id=b.node_id WHERE n.matter_id=?`, matterId).toArray()
}

export function associatedRoute(nodeId: unknown, edges: Row[], routes: Note[], routeNodes: ReadonlyMap<string, string>) {
  const adjacent = new Set(edges.filter(edge => edge.node_id === nodeId || edge.target_node_id === nodeId)
    .map(edge => edge.node_id === nodeId ? edge.target_node_id : edge.node_id))
  const matches = routes.filter(route => adjacent.has(routeNodes.get(route.id) ?? route.id))
  return matches.length === 1 ? matches[0].id : null
}

export function reasonSources(nodes: Row[], conditionIds: ReadonlySet<string>, own: string | undefined) {
  const picked = nodes.filter(n => n.is_picked && (n.kind === 'cause' || n.kind === 'blind') && conditionIds.has(String(n.condition_id)))
  const ownNode = nodes.find(n => n.origin === 'user' && n.said === 'reason' && n.text === own)
  const sources = ownNode && !picked.includes(ownNode) ? [...picked, ownNode] : picked
  return { picked, ownNode, sources }
}

export function insertLabReason(sql: SqlExecutor, matterId: string, now: number, routeId: string | null, node?: Row, own?: string) {
  const text = String(node?.text ?? own ?? '')
  if (!text.trim() || [...text].length > 1000 || text.includes('\0')) {
    throw new ApiError(400, 'INVALID_ARGUMENT', '请将要带入的理由缩短到 1000 字以内并去掉空字符。', { field: 'reasons' })
  }
  const id = uuidv7(now), origin = node?.reference_id ? 'reference' : node && node.origin !== 'user' ? 'node' : 'user'
  sql.exec(`INSERT INTO lab_reason(reason_id,matter_id,route_id,text,origin,node_id,reference_id,sort_order,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`, id,matterId,routeId,text,origin,node?.node_id ?? null,node?.reference_id ?? null,node?.ordinal ?? 0,now,now)
  return { reason_id: id, node_id: node?.node_id ?? null, origin, text, status: 'active', revision: 1 }
}

export function seedReasonConditions(sql: SqlExecutor, reasonId: unknown, sourceId: unknown, picked: Row[], edges: Row[],
  admitted: ReadonlyMap<string, number | null>) {
  const links = picked.filter(node => node.node_id === sourceId || edges.some(edge => edge.role === 'reason' && (
    edge.target_node_id === sourceId && edge.node_id === node.node_id || edge.node_id === sourceId && edge.target_node_id === node.node_id)))
    .map(node => String(node.condition_id))
  if (links.some(id => admitted.get(id) == null)) return
  for (const id of new Set(links)) sql.exec('INSERT INTO reason_condition VALUES(?,?,?)', reasonId,id,admitted.get(id))
}
