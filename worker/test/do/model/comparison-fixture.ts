import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { assemblePrompt } from '../../../src/ai/assemble'
import type { RunSpec } from '../../../src/ai/attempt'
import type { MetricsDO } from '../../../src/do/metrics'
import type { Env } from '../../../src/env'
import { uuidv7 } from '../../../src/lib/ids'
import { ensureSchema } from '../../../src/store/schema'

/** T09 owns creation of these rows. AT03 starts at the durable handoff to Pi. */
export async function registerComparison(spec: RunSpec) {
  const userId = uuidv7(), matter = uuidv7(), judgment = uuidv7(), version = uuidv7(), target = uuidv7()
  const authorization = uuidv7(), task = uuidv7(), request = uuidv7()
  const bindings = env as unknown as Env
  const metrics = (bindings.METRICS as DurableObjectNamespace<MetricsDO>).getByName('global')
  await metrics.initVisitorBoundary(userId, Date.now())
  const visitor = bindings.VISITORS.getByName(userId)
  spec.recoveryOwner = { userId, epoch: 0 }
  const { inputDigest } = await assemblePrompt(spec)
  const scope = { reasons: true, conditions: true }
  await runInDurableObject(visitor, (_, ctx) => {
    const sql = ctx.storage.sql, now = Date.now()
    ensureSchema(sql, now, work => ctx.storage.transactionSync(work))
    sql.exec('INSERT INTO visitor(user_id,created_at,updated_at,last_seen_at) VALUES(?,?,?,?)',userId,now,now,now)
    sql.exec("INSERT INTO matter(matter_id,user_id,title,scenario,entry,is_saved,created_at,updated_at) VALUES(?,?,?,'career','explore',1,?,?)",
      matter,userId,'方案对照',now,now)
    sql.exec('INSERT INTO judgment_record(judgment_id,user_id,matter_id,title,last_version_number,created_at,updated_at) VALUES(?,?,?,?,2,?,?)',
      judgment,userId,matter,'方案对照',now,now)
    for (const [i,id] of [version,target].entries()) sql.exec(`INSERT INTO judgment_version(version_id,judgment_id,user_id,matter_id,version_number,title,
      stance_text,snapshot_schema_version,snapshot_json,saved_at) VALUES(?,?,?,?,?,'方案对照','待核实',1,'{}',?)`,id,judgment,userId,matter,i+1,now)
    sql.exec(`INSERT INTO authorization_record(authorization_id,user_id,purpose,judgment_id,version_id,target_kind,target_id,scope_json,status,authorized_at,created_at)
      VALUES(?,?,'judgment_comparison',?,?,'version',?,?,'authorized',?,?)`, authorization,userId,judgment,version,target,JSON.stringify(scope),now,now)
    sql.exec(`INSERT INTO gen_task(task_id,user_id,call_kind,purpose,target_id,trigger_request_id,status,attempt_count,max_attempts,deadline_at,input_digest,created_at,updated_at)
      VALUES(?,?,'A6','change_explain',?,?,'running',1,2,?,?,?,?)`,task,userId,authorization,request,now+20_000,inputDigest,now,now)
    sql.exec(`INSERT INTO gen_run(run_id,task_id,attempt,model_name,prompt_version,schema_version,status,started_at)
      VALUES(?,?,1,'deepseek-flash','A6.v1','1','running',?)`,spec.runId,task,now)
  })
  return { visitor, authorization, task, grant: { userId, versionId: version, targetKind: 'version' as const, targetId: target, scope } }
}
