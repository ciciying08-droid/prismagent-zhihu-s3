import type { Env } from '../env'
import type { MetricsDO } from '../do/metrics'
import { ApiError } from '../lib/errors'

export function recoveryMetrics(env: Pick<Env, 'METRICS'>) {
  return (env.METRICS as DurableObjectNamespace<MetricsDO>).getByName('global', { locationHint: 'apac' })
}

export function recoveryUnavailable() {
  return new ApiError(500, 'INTERNAL_ERROR', '访客数据暂不可用。')
}

export async function openRecoveryEpoch(env: Pick<Env, 'METRICS'>, userId: string) {
  const state = await recoveryMetrics(env).visitorRecoveryState(userId)
  return state.status === 'open' ? state.epoch : null
}

export async function openRunEpoch(env: Pick<Env, 'METRICS'>, userId: string) {
  const state = await recoveryMetrics(env).visitorRecoveryState(userId)
  return state.status === 'open' && !(state.operation?.allData && state.operation.pending) ? state.epoch : null
}

type RecoveryEnv = Pick<Partial<Env>, 'PREVIEW_PITR' | 'MODEL_MODE' | 'ZHIHU_MODE' | 'LOCAL_RECOVERY'>

export function previewPitrEnabled(env: RecoveryEnv) {
  return env.PREVIEW_PITR === '1' && env.LOCAL_RECOVERY !== '1' && env.MODEL_MODE === 'fake' && env.ZHIHU_MODE === 'fake'
}

export function recoveryEnabled(env: RecoveryEnv) {
  return previewPitrEnabled(env) || localRecoveryEnabled(env)
}

export function localRecoveryEnabled(env: { LOCAL_RECOVERY?: string; MODEL_MODE?: string; ZHIHU_MODE?: string }) {
  return env.LOCAL_RECOVERY === '1' && env.MODEL_MODE === 'fake' && env.ZHIHU_MODE === 'fake'
}
