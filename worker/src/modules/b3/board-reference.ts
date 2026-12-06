import type { Env } from '../../env'
import type { SqlExecutor } from '../../store/schema'
import { finishJob, retryJob } from '../b1/lifecycle/jobs'
import { removeLabReferenceCopies } from '../b5/reference-conditions'
import { configuredConditionKey } from '../b5/configuration'

export function checkLabReady(sql: SqlExecutor, matterId: string) {
  sql.exec(`UPDATE matter_state SET lab_ready=0 WHERE matter_id=? AND lab_ready=1 AND
    (SELECT COUNT(*) FROM lab_route WHERE matter_id=?)<2`, matterId, matterId)
}

/** Mutate only the live matter in the caller's transaction. Its caller resets the event baseline once. */
export function revokeBoardReference(sql: SqlExecutor, matterId: string, referenceId: string, kv: DurableObjectStorage['kv'], now: number): boolean {
  const ref = sql.exec("SELECT 1 FROM history_reference WHERE matter_id=? AND reference_id=? AND status='active'", matterId, referenceId).toArray()[0]
  if (!ref) return false
  // User-entered claim fields belong to this matter. Remove only copies linked to the revoked source.
  const annotation = sql.exec("SELECT review_json FROM strata_annotation WHERE matter_id=? AND target_key='decision-review'", matterId).toArray()[0]
  if (annotation?.review_json) {
    const review = JSON.parse(String(annotation.review_json)) as NonNullable<import('@prism/shared/domain/types').GeoAnnotation['review']>
    const removed = new Set(sql.exec('SELECT node_id FROM strata_node WHERE matter_id=? AND reference_id=?',
      matterId, referenceId).toArray().map(row => String(row.node_id)))
    const evidence = new Set(sql.exec(`SELECT DISTINCT nm.evidence_id FROM node_material nm JOIN strata_node n USING(node_id)
      WHERE n.matter_id=? AND n.reference_id=?`, matterId, referenceId).toArray().map(row => String(row.evidence_id)))
    const prior = JSON.stringify(review)
    if (review.premises?.some(row => removed.has(row.id))) {
      review.premises = review.premises.filter(row => !removed.has(row.id))
      review.confirmedPremises = null
    }
    for (const [key, item] of Object.entries(review.comparisons ?? {})) {
      // The stored basis includes the premise ids and their texts at confirmation time.
      if (evidence.has(key) || removed.has(item.target) || [...removed].some(id => item.basis.includes(id))) {
        delete review.comparisons![key]
      }
    }
    const updated = JSON.stringify(review)
    if (prior !== updated) sql.exec(`UPDATE strata_annotation SET review_json=?,review_revision=review_revision+1,updated_at=?
      WHERE matter_id=? AND target_key='decision-review'`,updated,now,matterId)
  }
  removeLabReferenceCopies(sql, kv, matterId, referenceId, now)
  const conditions = sql.exec('SELECT condition_id FROM lab_condition WHERE matter_id=? AND reference_id=?', matterId, referenceId).toArray()

  // A reason is conjunctive. Keeping just its surviving links would turn a missing premise into a positive result.
  const affected = sql.exec(`SELECT DISTINCT rc.reason_id FROM reason_condition rc JOIN lab_condition c USING(condition_id)
    WHERE c.matter_id=? AND c.reference_id=?`, matterId, referenceId).toArray()
  for (const { reason_id } of affected) {
    sql.exec('DELETE FROM reason_condition WHERE reason_id=?', reason_id)
    sql.exec('UPDATE lab_reason SET revision=revision+1,updated_at=? WHERE matter_id=? AND reason_id=?', now, matterId, reason_id)
  }

  // Source ids on annotations and pending feedback are logical links, with text of their own.
  sql.exec(`DELETE FROM strata_annotation WHERE matter_id=? AND (
    substr(target_key,3) IN (SELECT node_id FROM strata_node WHERE matter_id=? AND reference_id=?)
    OR (substr(target_key,1,2)='1:' AND substr(target_key,3) IN (
      SELECT nm.evidence_id FROM node_material nm JOIN strata_node n USING(node_id) WHERE n.matter_id=? AND n.reference_id=?
    ) AND NOT EXISTS (
      SELECT 1 FROM node_material nm JOIN strata_node n USING(node_id) WHERE nm.evidence_id=substr(target_key,3)
      AND n.matter_id=? AND n.reference_id IS NOT ? AND n.visibility='visible' AND n.status<>'irrelevant'
    )))`, matterId, matterId, referenceId, matterId, referenceId, matterId, referenceId)
  sql.exec(`DELETE FROM pending_change WHERE matter_id=? AND
    (from_node_id IN (SELECT node_id FROM strata_node WHERE matter_id=? AND reference_id=?) OR
     from_reason_id IN (SELECT r.reason_id FROM lab_reason r JOIN lab_route rt USING(route_id)
       LEFT JOIN strata_node n ON n.route_id=rt.route_id WHERE r.matter_id=? AND (r.reference_id=? OR n.reference_id=?)))`,
    matterId, matterId, referenceId, matterId, referenceId, referenceId)
  sql.exec(`DELETE FROM matter_route WHERE matter_id=? AND origin='reference' AND route_id IN
    (SELECT route_id FROM strata_node WHERE matter_id=? AND reference_id=?)`,matterId,matterId,referenceId)
  for (const { condition_id } of conditions) {
    // With the correction source gone, restore a node edited solely by that correction before SET NULL takes effect.
    sql.exec(`UPDATE strata_node AS n SET status=COALESCE((SELECT f.previous_node_status FROM fact_correction f
      WHERE f.node_id=n.node_id AND f.condition_id=n.condition_id AND f.undone_at IS NULL
        AND f.previous_node_status IN ('candidate','accepted','irrelevant') ORDER BY f.created_at,f.rowid LIMIT 1),'candidate'),
      revision=revision+1,updated_at=? WHERE n.matter_id=? AND n.condition_id=?
      AND n.status='edited' AND n.original_text IS NULL AND n.origin<>'reference'`, now, matterId, condition_id)
    sql.exec('DELETE FROM fact_correction WHERE matter_id=? AND condition_id=?', matterId, condition_id)
    sql.exec('DELETE FROM lab_condition WHERE matter_id=? AND condition_id=?', matterId, condition_id)
    kv.delete(configuredConditionKey(String(condition_id)))
  }
  sql.exec("DELETE FROM lab_reason WHERE matter_id=? AND reference_id=? AND origin='reference'", matterId, referenceId)
  sql.exec("DELETE FROM strata_node WHERE matter_id=? AND reference_id=? AND origin='reference'", matterId, referenceId)
  sql.exec("UPDATE history_reference SET status='revoked',scope_json=NULL,revoked_at=? WHERE matter_id=? AND reference_id=?", now, matterId, referenceId)
  checkLabReady(sql, matterId)
  return true
}

/** VisitorDO internal operation. A repeated delivery or an already purged authorization needs no further work. */
export function revokeBoardGrant(sql: SqlExecutor, userId: string, matterId: string, authorizationId: string, now: number) {
  sql.exec(`UPDATE authorization_record SET status='revoked',revoked_at=? WHERE authorization_id=? AND user_id=?
    AND matter_id=? AND purpose='exploration_context' AND status='authorized'`, now, authorizationId, userId, matterId)
}

/** MatterDO has committed revocation locally. Deliver its durable, id-only work before acknowledging the command. */
export async function flushBoardRevocations(sql: SqlExecutor, env: Env, matterId: string, dueOnly = false) {
  const jobs = sql.exec(`SELECT job_id,target_scope_id,json_extract(payload_json,'$.authorizationId') AS authorization_id
    FROM cross_store_job WHERE kind='revoke_reference' AND status='pending'
    AND json_extract(payload_json,'$.matterId')=? AND json_type(payload_json,'$.authorizationId')='text'
    AND (?=0 OR next_attempt_at<=?) ORDER BY created_at,job_id`, matterId, Number(dueOnly), Date.now()).toArray()
  for (const job of jobs) {
    const jobId = String(job.job_id)
    try {
      const owner = env.VISITORS.getByName(String(job.target_scope_id))
      const response = await owner.fetch(new Request('https://visitor/revoke-board-grant', { method: 'POST',
        body: JSON.stringify({ matterId, authorizationId: job.authorization_id }) }))
      if (!response.ok) throw Error('授权撤销待重试。')
      finishJob(sql, jobId)
    } catch (error) {
      retryJob(sql, jobId, Date.now(), 'grant_delivery_failed')
      if (!dueOnly) throw error
    }
  }
}
