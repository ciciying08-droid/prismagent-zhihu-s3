import { openRecoveryEpoch, recoveryMetrics, recoveryUnavailable } from './ops/recovery-access'
import { destructiveCommand } from './modules/b1/lifecycle/recovery-queue'
import { Hono } from 'hono'
import { COMMAND_SPECS, validateCommandRequest, type CommandName } from '@prism/shared'
import type { Env } from './env'
import type { VisitorDO } from './do/visitor'
import { ApiError, apiErrorFrom } from './lib/errors'
import { clearSessionCookie, issueSession, parseCookie, sessionCookieHeader, verifySession } from './lib/session'
import { uuidv7 } from './lib/ids'
import { guardAdmin, handleAdminMetrics, handleAdminMode } from './ops/admin'
import { testerCapacity, testerRegistry, verifyPreviewInvite } from './ops/test-invites'

export { PreviewRecovery } from './ops/preview-recovery-entry'
export { VisitorDO } from './do/visitor'
export { MatterDO } from './do/matter'
export { PiRunDO } from './do/pi-run'
export { MetricsDO } from './do/metrics'

type Variables = { traceId: string; userId: string; renewCookie?: string; recoveryEpoch?: number }

const app = new Hono<{ Bindings: Env; Variables: Variables }>()

function envelope(data: unknown, traceId: string): Response {
  return Response.json({ ok: true, data, traceId }, { headers: { 'cache-control': 'no-store' } })
}
function errorEnvelope(error: unknown, traceId: string): Response {
  const api = apiErrorFrom(error)
  return Response.json({ ok: false, error: { code: api.code, message: api.message, ...(api.details ? { details: api.details } : {}) }, traceId },
    { status: api.status, headers: { 'cache-control': 'no-store' } })
}

app.use('/api/*', async (context, next) => {
  context.set('traceId', crypto.randomUUID())
  await next()
  const epoch = context.get('recoveryEpoch')
  const userId = context.get('userId')
  if (epoch !== undefined && context.res.ok) {
    const allowed = async () => await openRecoveryEpoch(context.env, userId) === epoch
    try {
      if (!await allowed()) throw recoveryUnavailable()
      if (context.res.headers.get('content-type')?.startsWith('text/event-stream') && context.res.body) {
        const response = context.res
        const reader = response.body!.getReader()
        context.res = new Response(new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const chunk = await reader.read()
              if (chunk.done || !await allowed()) {
                controller.close()
                await reader.cancel()
              } else controller.enqueue(chunk.value)
            } catch {
              controller.close()
              await reader.cancel().catch(() => undefined)
            }
          },
          cancel: reason => reader.cancel(reason),
        }, { highWaterMark: 0 }), response)
      }
    } catch (error) {
      await context.res.body?.cancel().catch(() => undefined)
      context.set('renewCookie', undefined)
      context.res = errorEnvelope(error, context.get('traceId'))
    }
  }
  context.header('cache-control', 'no-store')
  context.header('x-trace-id', context.get('traceId'))
  const renewed = context.get('renewCookie')
  if (renewed) context.header('set-cookie', renewed)
})

app.get('/api/admin/metrics', (context) => handleAdminMetrics(context.req.raw, context.env))
app.post('/api/admin/mode', (context) => handleAdminMode(context.req.raw, context.env))

function visitorStub(env: Env, userId: string): DurableObjectStub {
  return env.VISITORS.get(env.VISITORS.idFromName(userId))
}
function matterStub(env: Env, matterId: string): DurableObjectStub {
  return env.MATTERS.get(env.MATTERS.idFromName(matterId))
}

async function sessionUser(context: { env: Env; req: { header(name: string): string | undefined } }): Promise<string | null> {
  try {
    const session = await verifySession(sessionCookieHeader(context.req.header('cookie') ?? null), context.env)
    return session.userId
  } catch {
    return null
  }
}

async function doFetch(stub: DurableObjectStub, path: string, init: RequestInit): Promise<Response> {
  return stub.fetch(new Request(`https://do${path}`, init))
}

async function parseJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const value = await request.json()
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not object')
    return value as Record<string, unknown>
  } catch {
    throw new ApiError(400, 'INVALID_ARGUMENT', '请求体必须是 JSON 对象。')
  }
}

function validateOnlineCommand(body: Record<string, unknown>): Record<string, unknown> {
  const result = validateCommandRequest(body)
  if (!result.ok) throw new ApiError(result.status, result.error.code, result.error.message, result.error.details)
  return result.value as unknown as Record<string, unknown>
}

app.post('/api/session', async (context) => {
  const traceId = context.get('traceId')
  let userId: string
  let existing = false
  try {
    const session = await verifySession(sessionCookieHeader(context.req.header('cookie') ?? null), context.env)
    userId = session.userId
    existing = true
  } catch {
    userId = uuidv7()
  }
  try {
    const stub = visitorStub(context.env, userId)
    const response = await doFetch(stub, '/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-trace-id': traceId },
      body: JSON.stringify({ userId, newIdentity: !existing }),
    })
    if (!response.ok) return response
    const { cookie } = await issueSession(userId, context.env)
    const data = await response.json()
    return Response.json(data, { headers: { 'cache-control': 'no-store', 'set-cookie': cookie } })
  } catch (error) {
    return errorEnvelope(error, traceId)
  }
})

async function requireUser(context: any): Promise<string> {
  const userId = await sessionUser(context)
  if (!userId) throw new ApiError(401, 'UNAUTHENTICATED', '请先申请会话。')
  const state = await recoveryMetrics(context.env).visitorRecoveryState(userId)
  if (state.status === 'deleted') throw new ApiError(401, 'UNAUTHENTICATED', '会话已失效。')
  if (state.status === 'isolated') throw recoveryUnavailable()
  const epoch = state.status === 'open' ? state.epoch
    : await (visitorStub(context.env, userId) as DurableObjectStub<VisitorDO>).recoveryAdmission()
  context.set('userId', userId)
  context.set('recoveryEpoch', epoch)
  const { cookie } = await issueSession(userId, context.env)
  context.set('renewCookie', cookie)
  return userId
}

app.post('/api/test-invites/:action', async context => {
  const traceId = context.get('traceId')
  try {
    const action = context.req.param('action')
    if (context.env.PREVIEW_TEST_INVITES !== '1' || !['check', 'redeem'].includes(action)) {
      throw new ApiError(404, 'NOT_FOUND', '这个站点未开通测试邀请。')
    }
    const origin = new URL(context.req.url).origin
    if (context.req.header('origin') !== origin || !context.req.header('content-type')?.startsWith('application/json')) {
      throw new ApiError(403, 'FORBIDDEN', '请在邀请链接所在的站点领取。')
    }
    const body = await parseJson(context.req.raw)
    if (Object.keys(body).length !== 1) throw new ApiError(400, 'INVALID_ARGUMENT', '邀请格式无效。')
    const invite = await verifyPreviewInvite(context.env.ADMIN_TOKEN, origin, body.token)
    if (!invite) throw new ApiError(403, 'FORBIDDEN', '邀请无效或已过期，请核对组内链接。')
    if (action === 'check') return envelope({ expiresAt: invite.expiresAt, capacity: testerCapacity }, traceId)
    const owner = await requireUser(context)
    return await doFetch(visitorStub(context.env, owner), '/test-invite', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-trace-id': traceId },
      body: JSON.stringify(invite),
    })
  } catch (error) { return errorEnvelope(error, traceId) }
})

app.post('/api/admin/test-invites/revoke', async context => {
  const traceId = context.get('traceId')
  try {
    if (context.env.PREVIEW_TEST_INVITES !== '1') throw new ApiError(404, 'NOT_FOUND', '这个站点未开通测试邀请。')
    const denied = await guardAdmin(context.req.raw, context.env)
    if (denied) return denied
    const body = await parseJson(context.req.raw)
    if (Object.keys(body).length !== 1 || typeof body.id !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(body.id)) {
      throw new ApiError(400, 'INVALID_ARGUMENT', '邀请编号无效。')
    }
    await testerRegistry(context.env, body.id).revokePreviewTesters()
    return envelope({ revoked: true }, traceId)
  } catch (error) { return errorEnvelope(error, traceId) }
})

app.get('/api/workspace', async (context) => {
  const traceId = context.get('traceId')
  try {
    const userId = await requireUser(context)
    const response = await doFetch(visitorStub(context.env, userId), '/workspace', { headers: { 'x-trace-id': traceId } })
    return response
  } catch (error) { return errorEnvelope(error, traceId) }
})

app.on(['GET','POST'],'/api/me/model-settings',async context=>{
  const traceId=context.get('traceId')
  try {
    const userId=await requireUser(context)
    const method=context.req.method
    if(method==='POST' && (!context.req.header('content-type')?.startsWith('application/json') ||
      (context.req.header('origin') && context.req.header('origin')!==new URL(context.req.url).origin))) {
      throw new ApiError(403,'FORBIDDEN','请在当前站点修改个人 API。')
    }
    return await doFetch(visitorStub(context.env,userId),'/model-settings',{
      method,headers:{'x-trace-id':traceId,'content-type':'application/json'},
      body:method==='POST'?JSON.stringify(await parseJson(context.req.raw)):undefined,
    })
  } catch(error){return errorEnvelope(error,traceId)}
})

app.get('/api/me/export', async (context) => {
  const traceId = context.get('traceId')
  try {
    const userId = await requireUser(context)
    const response = await doFetch(visitorStub(context.env, userId), '/export', { headers: { 'x-trace-id': traceId } })
    if (!response.ok) return response
    const body = await response.json() as { data: unknown }
    const date = new Date().toISOString().slice(0, 10)
    return new Response(JSON.stringify(body.data), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="prismagent-export-${date}.json"`,
        'cache-control': 'no-store',
      },
    })
  } catch (error) { return errorEnvelope(error, traceId) }
})

app.get('/api/workspace/events', async (context) => {
  const traceId = context.get('traceId')
  try {
    const userId = await requireUser(context)
    const url = new URL(context.req.url)
    const since = url.searchParams.get('since')
    const response = await doFetch(visitorStub(context.env, userId), `/events${since === null ? '' : `?since=${encodeURIComponent(since)}`}`, {
      headers: { 'x-trace-id': traceId, ...(context.req.header('last-event-id') ? { 'last-event-id': context.req.header('last-event-id')! } : {}) },
      signal: context.req.raw.signal,
    })
    return response
  } catch (error) { return errorEnvelope(error, traceId) }
})

app.post('/api/commands', async (context) => {
  const traceId = context.get('traceId')
  try {
    const userId = await requireUser(context)
    const body = validateOnlineCommand(await parseJson(context.req.raw))
    const command = body.command as Record<string, unknown>
    const type = command.type as string
    const spec = COMMAND_SPECS[type as CommandName]
    if (spec.channel !== 'V') throw new ApiError(400, 'INVALID_ARGUMENT', '这条命令属于事项接口。')
    const response = await doFetch(visitorStub(context.env, userId), '/commands', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-trace-id': traceId }, body: JSON.stringify(body),
    })
    if (type === 'profileClear' && response.ok) {
      const payload = await response.text()
      context.set('renewCookie', clearSessionCookie())
      return new Response(payload, { status: response.status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'set-cookie': clearSessionCookie() } })
    }
    return response
  } catch (error) { return errorEnvelope(error, traceId) }
})

app.post('/api/matters/:matterId/commands', async (context) => {
  const traceId = context.get('traceId')
  try {
    const userId = await requireUser(context)
    const matterId = context.req.param('matterId')
    const body = validateOnlineCommand(await parseJson(context.req.raw))
    const command = body.command as Record<string, unknown>
    const type = command.type as string
    const spec = COMMAND_SPECS[type as CommandName]
    if (spec.channel !== 'M') throw new ApiError(400, 'INVALID_ARGUMENT', '这条命令属于访客接口。')
    const visitor = visitorStub(context.env, userId)
    const authorization = await doFetch(visitor, '/authorize', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-trace-id': traceId }, body: JSON.stringify({ matterId }),
    })
    if (!authorization.ok) return authorization
    const authorized = await authorization.json() as { data: { expiresAt: number | null; isSaved: boolean } }
    if (!authorized.data.isSaved && authorized.data.expiresAt !== null && Date.now() >= authorized.data.expiresAt) {
      throw new ApiError(404, 'NOT_FOUND', '事项不存在。')
    }
    if (type === 'save' || type === 'decline' || type === 'labArchive') {
      return doFetch(visitor, '/commands', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-trace-id': traceId },
        body: JSON.stringify({ ...body, matterId }),
      })
    }
    const fenced = destructiveCommand(command as { type: string })
    const response = await doFetch(fenced ? visitor : matterStub(context.env, matterId), fenced ? '/cleanup-matter' : '/command', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-trace-id': traceId },
      body: JSON.stringify({
        requestId: body.requestId,
        expectedRevision: body.expectedRevision,
        command: body.command,
        userId,
        matterId,
        expiresAt: authorized.data.expiresAt,
      }),
    })
    return response
  } catch (error) { return errorEnvelope(error, traceId) }
})

app.post('/api/versions/:versionId/explanations', async (context) => {
  const traceId = context.get('traceId')
  try {
    const userId = await requireUser(context)
    const body = await parseJson(context.req.raw)
    const version = encodeURIComponent(context.req.param('versionId'))
    return await doFetch(visitorStub(context.env, userId), '/explanations?versionId=' + version, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-trace-id': traceId }, body: JSON.stringify(body),
    })
  } catch (error) { return errorEnvelope(error, traceId) }
})

app.get('/api/matters/:matterId/events', async (context) => {
  const traceId = context.get('traceId')
  try {
    const userId = await requireUser(context)
    const matterId = context.req.param('matterId')
    const visitor = visitorStub(context.env, userId)
    const authorization = await doFetch(visitor, '/authorize', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-trace-id': traceId }, body: JSON.stringify({ matterId }),
    })
    if (!authorization.ok) return authorization
    const url = new URL(context.req.url)
    const since = url.searchParams.get('since')
    return await doFetch(matterStub(context.env, matterId), `/events?matterId=${encodeURIComponent(matterId)}${since === null ? '' : `&since=${encodeURIComponent(since)}`}`, {
      headers: { 'x-trace-id': traceId, ...(context.req.header('last-event-id') ? { 'last-event-id': context.req.header('last-event-id')! } : {}) },
      signal: context.req.raw.signal,
    })
  } catch (error) { return errorEnvelope(error, traceId) }
})

app.notFound((context) => errorEnvelope(new ApiError(404, 'NOT_FOUND', '找不到该接口。'), crypto.randomUUID()))

app.onError((error, context) => errorEnvelope(error, context.get('traceId') ?? crypto.randomUUID()))

export default app
