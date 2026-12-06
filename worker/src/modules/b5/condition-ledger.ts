import { CURRENT_TOPIC } from '../b1/core/topic-revision'
import {
  LEDGER_CONDITION_LABEL_MAX, LEDGER_CONDITION_VALUE_MAX, LEDGER_EFFECT_NOTE_MAX, type LedgerStatus,
} from '@prism/shared/domain/ledger'
import type { LedgerEffectDraft } from '@prism/shared/schemas'
import { ApiError } from '../../lib/errors'
import { uuidv7 } from '../../lib/ids'
import { nodeTextKey } from '../../lib/text'
import type { SqlExecutor } from '../../store/schema'

export function conditionById(sql: SqlExecutor, matterId: string, id: unknown) {
  const row = sql.exec('SELECT * FROM lab_condition WHERE matter_id=? AND condition_id=?',matterId,id).toArray()[0]
  if (!row) throw new ApiError(404,'NOT_FOUND','条件不存在。')
  return row
}

export const trimLedgerText = (text: string, max: number) => [...text.trim().replaceAll('\0','')].slice(0,max).join('')

export function boundedCondition(label: string, values: string[]) {
  const name = trimLedgerText(label,LEDGER_CONDITION_LABEL_MAX)
  const options = values.map(value => trimLedgerText(value,LEDGER_CONDITION_VALUE_MAX))
  if (!name || options.length !== 2 || options.some(value=>!value) || options[0] === options[1]) return
  return { label:name, values:options as [string,string] }
}

export function validEffects(effects: LedgerEffectDraft[], allowed: ReadonlySet<string>): LedgerEffectDraft[] {
  const pairs = new Map<string, Map<number, LedgerEffectDraft>>()
  for (const entry of effects) {
    if (!allowed.has(entry.route_id) || (entry.value_index !== 0 && entry.value_index !== 1)) continue
    const byValue = pairs.get(entry.route_id) ?? new Map<number,LedgerEffectDraft>()
    byValue.set(entry.value_index,{...entry,note:trimLedgerText(entry.note,LEDGER_EFFECT_NOTE_MAX)})
    pairs.set(entry.route_id,byValue)
  }
  return [...pairs.values()].filter(pair=>pair.size===2).flatMap(pair=>[...pair.values()])
}

export function writeEffect(sql: SqlExecutor, conditionId: unknown, routeId: unknown, value: unknown, effect: unknown,
  note: string, origin: 'ai' | 'user', now: number) {
  sql.exec(`INSERT INTO condition_effect(condition_id,route_id,value,effect,note,origin,updated_at) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(condition_id,route_id,value) DO UPDATE SET effect=excluded.effect,note=excluded.note,
    origin=excluded.origin,updated_at=excluded.updated_at WHERE condition_effect.origin='ai' OR excluded.origin='user'`,
    conditionId,routeId,value,effect,note,origin,now)
}

interface ConditionDraft {
  label: string
  values: [string,string]
  detail?: string
  status: Exclude<LedgerStatus,'withdrawn'>
  origin: 'ai' | 'user'
  effects: LedgerEffectDraft[]
  quote?: string
  sourceMessageId?: string
}

function labelKey(text: string) {
  return nodeTextKey(text).replace(/(能否|是否|可否|是否可以|能不能|可不可以|可以|能够)/gu,'')
}

export function putCondition(sql: SqlExecutor, matterId: string, now: number, draft: ConditionDraft) {
  const key = labelKey(draft.label)
  const found = sql.exec(`SELECT condition_id,label,status FROM lab_condition WHERE matter_id=? AND topic_revision=${CURRENT_TOPIC} AND status<>'withdrawn'
    AND reference_id IS NULL ORDER BY status='accepted' DESC,sort_order,condition_id`,matterId)
    .toArray().find(row=>String(row.label)===draft.label || key && labelKey(String(row.label))===key)
  if (found) {
    if (draft.status==='accepted' && found.status==='candidate') sql.exec(`UPDATE lab_condition
      SET status='accepted',origin='user',quote=?,source_message_id=?,detail=COALESCE(?,detail),revision=revision+1,updated_at=?
      WHERE condition_id=?`,draft.quote ?? '',draft.sourceMessageId ?? null,draft.detail ?? null,now,found.condition_id)
    return String(found.condition_id)
  }
  const id = uuidv7(now)
  sql.exec(`INSERT INTO lab_condition(condition_id,matter_id,label,detail,value_a,value_b,status,origin,quote,source_message_id,
    sort_order,created_at,updated_at)
    SELECT ?,?,?,?,?,?,?,?,?,?,COALESCE(MAX(sort_order)+1,0),?,? FROM lab_condition WHERE matter_id=?`,
    id,matterId,draft.label,draft.detail ?? null,...draft.values,draft.status,draft.origin,draft.quote ?? '',
    draft.sourceMessageId ?? null,now,now,matterId)
  for (const e of draft.effects) writeEffect(sql,id,e.route_id,e.value_index,e.effect,e.note,'ai',now)
  return id
}
