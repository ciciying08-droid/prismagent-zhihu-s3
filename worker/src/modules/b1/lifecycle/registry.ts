import type { SqlExecutor } from '../../../store/schema'
import type { Job, JobKind } from './jobs'

export interface JobRunnerContext {
  userId: string
  sql: SqlExecutor
  now: number
  fetchMatter: (matterId: string, path: string, init?: RequestInit) => Promise<Response>
}

export type JobHandler = (job: Job, context: JobRunnerContext) => Promise<void>

const handlers = new Map<JobKind, JobHandler>()

/**
 * T04b 的作业注册口：T05/T07/T09 各自注册剩余作业处理器。
 * 处理器必须幂等；重复投递由 cross_store_job 的作业编号和各自业务条件去重。
 */
export function registerJobHandler(kind: JobKind, handler: JobHandler): void {
  if (handlers.has(kind)) throw new Error(`job handler already registered: ${kind}`)
  handlers.set(kind, handler)
}

export function jobHandlerFor(kind: JobKind): JobHandler | undefined {
  return handlers.get(kind)
}

export function registeredJobKinds(): JobKind[] {
  return [...handlers.keys()]
}
