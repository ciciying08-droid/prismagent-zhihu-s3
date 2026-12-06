import { remapOption } from '@prism/shared/domain/rules'
import { ApiError } from '../../lib/errors'
import type { SqlExecutor } from '../../store/schema'
import { boundedCondition, conditionById, writeEffect } from './condition-ledger'
import { assertRevision, eventPatch, type CommandContext, type CommandResult } from '../b1/core/command'
import { projectCorrections, projectKnown, projectLabCandidates, projectLabInputs } from '../b1/core/projection'
import { boardEligible } from '../b2/checklist'
import { routeById, syncRouteNodes, updateRoute } from './route-ledger'
import { currentTopicRevision } from '../b1/core/topic-revision'
import { checkConditionCapacity } from './reference-conditions'

export function routeCommand(context: CommandContext): CommandResult {
  const { sql, now, command, expectedRevision } = context, matterId = context.matterId!
  const targets = command.targets as { id: string; revision: number }[] | undefined
  let result: { data: Record<string, unknown>; revision: number }
  if (targets) {
    const revision = Number(sql.exec('SELECT topic_revision FROM matter_state WHERE matter_id=?',matterId).one().topic_revision)
    assertRevision(revision,expectedRevision,'主张')
    const basis = currentTopicRevision(sql,matterId)
    if (new Set(targets.map(target=>target.id)).size !== targets.length)
      throw new ApiError(400,'INVALID_ARGUMENT','撤回路线不能重复。',{field:'targets'})
    for (const target of targets) {
      const route = routeById(sql,matterId,target.id)
      assertRevision(Number(route.revision),target.revision,'路线')
      if (Number(route.topic_revision) >= basis || route.status !== 'accepted')
        throw new ApiError(422,'RULE_VIOLATION','请选择可撤回的旧题路线。',{reason:'route_status'})
    }
    for (const target of targets) updateRoute({ ...context, expectedRevision: target.revision,
      command: { type:'route',op:'withdraw',id:target.id } })
    result = { data: { ids: targets.map(target=>target.id) }, revision }
  } else {
    const { id, revision } = updateRoute(context)
    result = { data: { id }, revision }
  }
  if (sql.exec('SELECT 1 FROM gen_task WHERE matter_id=? AND chain_id IS NOT NULL LIMIT 1',matterId).toArray().length) {
    syncRouteNodes(sql,matterId,now)
  }
  const state = sql.exec('SELECT understanding FROM matter_state WHERE matter_id=?',matterId).one()
  const understandingEnough = boardEligible(sql,matterId,Number(state.understanding))
  sql.exec('UPDATE matter_state SET is_understanding_enough=?,updated_at=? WHERE matter_id=?',Number(understandingEnough),now,matterId)
  const { scenario: _, references: __, ...inputs } = projectLabInputs(sql,matterId)
  return { ...result, userCommit:true,
    events:[eventPatch({...inputs,updated:now,known:projectKnown(sql,matterId),understandingEnough})] }
}

export function editCondition(context: CommandContext): CommandResult {
  const { sql, now, command, expectedRevision } = context, matterId=context.matterId!
  const row = conditionById(sql,matterId,command.id)
  const id = String(row.condition_id), revision = Number(row.revision)
  assertRevision(revision,expectedRevision,'条件')
  const admit = row.status==='candidate' && command.op!=='reject' &&
    sql.exec('SELECT lab_ready FROM matter_state WHERE matter_id=?',matterId).one().lab_ready===1
  if (admit) checkConditionCapacity(sql,matterId)
  if (command.op==='accept' || command.op==='reject') {
    if (row.status!=='candidate') throw new ApiError(422,'RULE_VIOLATION','该条件已处理。',{reason:'condition_status'})
    const status = command.op==='accept' ? 'accepted' : 'withdrawn'
    sql.exec(`UPDATE lab_condition SET status=?,revision=revision+1,updated_at=?,
      in_lab=CASE WHEN ?='withdrawn' THEN 0 ELSE in_lab END WHERE condition_id=?`,status,now,status,id)
  } else {
    if (row.status==='withdrawn') throw new ApiError(422,'RULE_VIOLATION','该条件已撤回。',{reason:'condition_status'})
    const label = String(command.label).trim()
    const values = (command.values as string[]).map(value=>value.trim())
    const fields = boundedCondition(label,values)
    if (!fields || label.includes('\0') || values.some(v=>v.includes('\0')) || String(command.detail ?? '').includes('\0'))
      throw new ApiError(400,'INVALID_ARGUMENT','请填写条件短名和两个不同取值。',{field:'values'})
    const from = [String(row.value_a),String(row.value_b)]
    if (values.some((v,i)=>v!==from[i])) {
      const effects = sql.exec('DELETE FROM condition_effect WHERE condition_id=? RETURNING *',id).toArray()
      for (const e of effects) {
        const value = remapOption(e.value,from,fields.values)
        if (value!==null) writeEffect(sql,id,e.route_id,value,e.effect,String(e.note),e.origin as 'user' | 'ai',now)
      }
      for (const link of sql.exec('SELECT * FROM reason_condition WHERE condition_id=?',id).toArray()) {
        const value = remapOption(link.holds_when_value,from,fields.values)
        if (value===link.holds_when_value) continue
        if (value===null) sql.exec('DELETE FROM reason_condition WHERE reason_id=?',link.reason_id)
        else sql.exec('UPDATE reason_condition SET holds_when_value=? WHERE reason_id=? AND condition_id=?',value,link.reason_id,id)
        sql.exec('UPDATE lab_reason SET revision=revision+1,updated_at=? WHERE reason_id=?',now,link.reason_id)
      }
      for (const edit of sql.exec('SELECT * FROM fact_correction WHERE condition_id=?',id).toArray()) {
        const move = (value:unknown)=>value===null ? null : remapOption(value,from,fields.values) ?? -1
        sql.exec('UPDATE fact_correction SET previous_verified=?,previous_current=?,new_value=? WHERE correction_id=?',
          move(edit.previous_verified),move(edit.previous_current),move(edit.new_value),edit.correction_id)
      }
    }
    const mapped = (v:unknown)=>remapOption(v,from,fields.values)
    sql.exec(`UPDATE lab_condition SET label=?,detail=?,value_a=?,value_b=?,verified_value=?,current_value=?,baseline_value=?,
      revision=revision+1,updated_at=? WHERE condition_id=?`,label,command.detail ?? row.detail,...fields.values,
      mapped(row.verified_value),mapped(row.current_value),mapped(row.baseline_value),now,id)
  }
  // A confirmation or a saved edit in the lab is an explicit choice to try this condition.
  if (admit) sql.exec(`UPDATE lab_condition SET status='accepted',in_lab=1,
    current_value=COALESCE(verified_value,current_value),baseline_value=COALESCE(verified_value,baseline_value)
    WHERE condition_id=?`,id)
  return conditionResult(sql,matterId,id,revision+1,true)
}

export function changeEffect(context: CommandContext): CommandResult {
  const { sql, now, command, expectedRevision } = context, matterId=context.matterId!
  const row = conditionById(sql,matterId,command.conditionId)
  const route = routeById(sql,matterId,command.routeId)
  const id = String(row.condition_id), revision = Number(row.revision)
  assertRevision(revision,expectedRevision,'条件')
  if (row.status==='withdrawn' || route.status==='withdrawn')
    throw new ApiError(422,'RULE_VIOLATION','该条件或路线已撤回。',{reason:'condition_status'})
  const note = String(command.note ?? '').trim()
  if (note.includes('\0')) throw new ApiError(400,'INVALID_ARGUMENT','影响理由不能含空字符。',{field:'note'})
  writeEffect(sql,id,route.route_id,command.value,command.effect,note,'user',now)
  sql.exec('UPDATE lab_condition SET revision=revision+1,updated_at=? WHERE condition_id=?',now,id)
  return conditionResult(sql,matterId,id,revision+1)
}

function conditionResult(sql: SqlExecutor,matterId: string,id: string,revision: number, includeCorrections=false): CommandResult {
  const { conditions, facts, clues, reasons, values, labV2 } = projectLabInputs(sql,matterId)
  return {data:{id},revision,userCommit:true,events:[eventPatch({conditions,facts,clues,reasons,values,labCandidates:projectLabCandidates(sql,matterId),
    ...(includeCorrections ? projectCorrections(sql,matterId) : {}),...(labV2 ? {labV2} : {})})]}
}
