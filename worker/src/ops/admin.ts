/**
 * T05 两个运维接口处理器（02 §5.7、04 §2.3），供 T04a 挂载到 Hono 路由。
 *
 * 两条路由从 MetricsDO 获取限流许可，然后在 Worker 校验口令。
 * 响应信封形状遵循 @prism/shared 的 ApiResponse。
 */

import { ADMIN_AUTHORIZATION, ERROR_HTTP_STATUS, type ErrorCode } from '@prism/shared'
import type { MetricsDO } from '../do/metrics'
import { ADMIN_RATE_OBJECT } from './admin-rate'

/** 测试与装配方可传入的环境形状。 */
export interface AdminEnv {
  ADMIN_TOKEN?: string
  METRICS: DurableObjectNamespace
}

export async function verifyAdminToken(request: Request, env: { ADMIN_TOKEN?: string }): Promise<boolean> {
  const expected = env.ADMIN_TOKEN
  if (!expected) return false
  const header = request.headers.get(ADMIN_AUTHORIZATION.header)
  const prefix = `${ADMIN_AUTHORIZATION.scheme} `
  if (!header || !header.startsWith(prefix)) return false

  const encoder = new TextEncoder()
  const [providedDigest, expectedDigest] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(header.slice(prefix.length))),
    crypto.subtle.digest('SHA-256', encoder.encode(expected)),
  ])
  return crypto.subtle.timingSafeEqual(providedDigest, expectedDigest)
}

function envelope(code: ErrorCode, message: string, field?: string): Response {
  return Response.json({
    ok: false,
    error: { code, message, ...(field === undefined ? {} : { details: { field } }) },
    traceId: crypto.randomUUID(),
  }, { status: ERROR_HTTP_STATUS[code], headers: { 'Cache-Control': 'no-store' } })
}

function ok(data: unknown): Response {
  return Response.json({
    ok: true,
    data,
    traceId: crypto.randomUUID(),
  }, { headers: { 'Cache-Control': 'no-store' } })
}

function metricsStub(env: AdminEnv, name: string): DurableObjectStub<MetricsDO> {
  const ns = env.METRICS
  return ns.get(ns.idFromName(name), { locationHint: 'apac' }) as DurableObjectStub<MetricsDO>
}

/** 先在独立对象计入限流窗口，再校验凭据。 */
export async function guardAdmin(request: Request, env: AdminEnv): Promise<Response | null> {
  const source = request.headers.get('cf-connecting-ip') ?? 'local'
  if (!await metricsStub(env, ADMIN_RATE_OBJECT).takeAdminRequest(source)) {
    return envelope('RATE_LIMITED', '运维接口请求过于频繁。')
  }
  if (!await verifyAdminToken(request, env)) {
    return envelope('UNAUTHENTICATED', '缺少或错误的运维口令。')
  }
  return null
}

/** GET /api/admin/metrics?days=1..7 */
export async function handleAdminMetrics(request: Request, env: AdminEnv): Promise<Response> {
  try {
    const rejected = await guardAdmin(request, env)
    if (rejected) return rejected

    const params = new URL(request.url).searchParams
    if (Array.from(params.keys()).some(key => key !== 'days')) {
      return envelope('INVALID_ARGUMENT', '只接受 days 查询参数。', 'query')
    }
    const days = params.getAll('days')
    if (days.length > 1 || (days.length === 1 && !/^[1-7]$/.test(days[0]))) {
      return envelope('INVALID_ARGUMENT', 'days 须为 1 到 7 的整数。', 'days')
    }
    return ok(await metricsStub(env, 'global').getAdminMetrics(days.length === 0 ? 1 : Number(days[0])))
  } catch {
    return envelope('INTERNAL_ERROR', '运维指标暂时不可用。')
  }
}

/** POST /api/admin/mode，请求体 {"mode":"live"|"replay"}，拒绝未知字段。 */
export async function handleAdminMode(request: Request, env: AdminEnv): Promise<Response> {
  try {
    const rejected = await guardAdmin(request, env)
    if (rejected) return rejected

    let body: unknown
    try { body = await request.json() } catch { body = null }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return envelope('INVALID_ARGUMENT', '请求体须为 JSON 对象。', 'mode')
    }
    const entries = Object.entries(body)
    if (entries.length !== 1 || entries[0][0] !== 'mode' || (entries[0][1] !== 'live' && entries[0][1] !== 'replay')) {
      return envelope('INVALID_ARGUMENT', '只接受 {"mode":"live"} 或 {"mode":"replay"}。', 'mode')
    }
    return ok(await metricsStub(env, 'global').switchMode(entries[0][1]))
  } catch {
    return envelope('INTERNAL_ERROR', '运维模式暂时不可用。')
  }
}
