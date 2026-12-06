import type { Env } from '../../../env'
import type { SqlExecutor } from '../../../store/schema'
import { finishJob } from './jobs'

export async function deliverReferenceRevocation(env: Env, sql: SqlExecutor, jobId: string, payload: Record<string, unknown>) {
  const { matterId, referenceId, versionId } = payload
  if (typeof matterId !== 'string' || !matterId) throw Error('missing revoke_reference matter')
  const target = typeof referenceId === 'string' && referenceId ? { referenceId }
    : typeof versionId === 'string' && versionId ? { versionId } : undefined
  if (!target) throw Error('missing revoke_reference target')
  const response = await env.MATTERS.get(env.MATTERS.idFromName(matterId)).fetch(new Request('https://matter/revoke-reference', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(target),
  }))
  if (!response.ok && response.status !== 404) throw Error('revoke_reference failed')
  finishJob(sql, jobId)
}

/** Complete outstanding matter cleanup before exposing newly read state or acknowledging version deletion. */
export async function flushReferenceRevocations(env: Env, sql: SqlExecutor, matterId?: string) {
  const scope = matterId === undefined ? '' : " AND json_extract(payload_json,'$.matterId')=?"
  const jobs = sql.exec("SELECT job_id,payload_json FROM cross_store_job WHERE kind='revoke_reference' AND status='pending'" +
    scope + ' ORDER BY created_at,job_id', ...(matterId === undefined ? [] : [matterId])).toArray()
  for (const job of jobs) await deliverReferenceRevocation(env, sql, String(job.job_id), JSON.parse(String(job.payload_json)))
}
