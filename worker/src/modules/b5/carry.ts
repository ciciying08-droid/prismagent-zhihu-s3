import { ApiError } from '../../lib/errors'
import type { CommandContext, CommandResult } from '../b1/core/command'
import { setLabMembers } from './configuration'
import { projectRouteLedger, routeEntry } from './route-ledger'

export function carryFromBoard(context: CommandContext, kv: DurableObjectStorage['kv']): CommandResult {
  const { sql } = context, matterId = context.matterId!
  const routes = projectRouteLedger(sql,matterId), entry = routeEntry(routes)
  const members = sql.exec('SELECT route_id FROM lab_route WHERE matter_id=? ORDER BY sort_order,route_id',matterId)
    .toArray().map(row => String(row.route_id))
  if (members.length < 2 && entry.mode !== 'auto') throw new ApiError(422,'RULE_VIOLATION',
    entry.mode === 'pick' ? '请选择 2–3 条路线后再进入实验室。' : '还差一条路，请先补齐。',
    { reason: entry.mode === 'pick' ? 'pick_routes' : 'route_count' })
  const conditions = sql.exec(`SELECT c.condition_id FROM lab_condition c WHERE c.matter_id=? AND c.status<>'withdrawn'
    AND (c.in_lab=1 OR EXISTS(SELECT 1 FROM strata_node n WHERE n.condition_id=c.condition_id
      AND n.matter_id=c.matter_id AND n.is_picked=1 AND n.visibility='visible' AND n.status<>'irrelevant'))
    ORDER BY c.in_lab DESC,c.sort_order,c.condition_id`,matterId).toArray().map(row => String(row.condition_id))
  return setLabMembers(context,kv,members.length >= 2 ? members : entry.routeIds,conditions,true)
}
