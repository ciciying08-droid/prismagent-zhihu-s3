import { DEEPSEEK_ONLY_MESSAGE, deepSeekEndpoint } from '@prism/shared'
import { ApiError } from '../../lib/errors'
import type { Env } from '../../env'
import { activeTesterGrant, testerGrantKey, type PreviewInvite } from '../../ops/test-invites'
import { canonicalJson, sha256Hex } from '../../lib/json'

export type PersonalModel = { protocol: 'chat'; baseUrl: string; model: string; key: string }
type Description = Omit<PersonalModel, 'key' | 'protocol'> & { protocol: string; lastFour: string }
type Stored = {
  recoveryEpoch: number
  revision: number
  config: Description | null
  secret?: string
  iv?: string
  requestId: string
  digest: string
}
const SETTINGS = 'model-access:settings'
const USED = 'model-access:free-count'
const paidMarker = (id: string) => 'model-access:personal:' + id
const invalid = (message: string) => new ApiError(400, 'INVALID_ARGUMENT', message)
const required = () =>
  new ApiError(422, 'RULE_VIOLATION', '免费体验已用完，请在个人中心配置个人 API 后创建新事项。', {
    reason: 'personal_api_required',
  })
type KV = DurableObjectStorage['kv']
export function modelStatus(kv: KV) {
  const entry = kv.get<Stored>(SETTINGS)
  const config = entry?.config
  return {
    remaining: Math.max(0, 2 - (kv.get<number>(USED) ?? 0)),
    revision: entry?.revision ?? 0,
    config: config && deepSeekEndpoint(config.protocol, config.baseUrl) ? config : null,
  }
}
// Called under the same synchronous transaction as the creation receipt and directory row.
export function admitModel(kv: KV, id: string, tester?: PreviewInvite | null): boolean {
  const { remaining, config } = modelStatus(kv)
  if (remaining > 0) {
    kv.put(USED, (kv.get<number>(USED) ?? 0) + 1)
    return false
  }
  if (tester && tester.expiresAt > Date.now()) {
    kv.put(paidMarker(id), tester.id)
    return false
  }
  if (!config) throw required()
  kv.put(paidMarker(id), true)
  return true
}
// The recovery epoch is kept outside restored visitor data. A restored key must be re-entered.
export function discardRestoredCredential(kv: KV, epoch: number) {
  const saved = kv.get<Stored>(SETTINGS)
  if (saved?.config && (saved.recoveryEpoch ?? 0) < epoch) {
    kv.put(SETTINGS, {
      config: null,
      revision: saved.revision + 1,
      requestId: '',
      digest: '',
      recoveryEpoch: epoch,
    } satisfies Stored)
  }
}
export function removeVisitorModel(kv: KV) {
  kv.delete(SETTINGS)
  kv.delete(USED)
  kv.delete(testerGrantKey)
  for (const [key] of kv.list({ prefix: 'model-access:personal:' })) kv.delete(key)
}
export function validatePersonalModel(raw: unknown): PersonalModel {
  if (!raw || typeof raw !== 'object') throw invalid('请填写 API 配置。')
  const v = raw as Record<string, unknown>
  const baseUrl = deepSeekEndpoint(v.protocol, v.baseUrl)
  if (!baseUrl) throw invalid(DEEPSEEK_ONLY_MESSAGE)
  if (Object.keys(v).some((k) => !['baseUrl', 'protocol', 'key', 'model'].includes(k)))
    throw invalid('请填写 API 配置。')
  if (
    typeof v.model !== 'string' ||
    !v.model.trim() ||
    v.model.length > 180 ||
    /[\s?#\\]/.test(v.model.trim())
  )
    throw invalid('请填写服务商提供的模型名称。')
  if (typeof v.key !== 'string' || !/^[\x21-\x7e]{8,2048}$/.test(v.key.trim()))
    throw invalid('请填写有效的 API Key。')
  return {
    protocol: 'chat',
    baseUrl,
    model: v.model.trim(),
    key: v.key.trim(),
  }
}
const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
const encode = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b)))
async function encryptionKey(env: Env) {
  if (!env.MODEL_CREDENTIAL_KEY) throw new ApiError(500, 'INTERNAL_ERROR', '个人 API 密钥服务尚未配置。')
  return crypto.subtle.importKey('raw', bytes(env.MODEL_CREDENTIAL_KEY), { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ])
}
export async function saveModelSettings(
  storage: DurableObjectStorage,
  env: Env,
  userId: string,
  recoveryEpoch: number,
  body: unknown,
  assertOwner: () => void,
) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('设置请求无效，请刷新后重试。')
  const { requestId, revision, config: input } = body as Record<string, unknown>
  if (
    Object.keys(body).some((k) => !['requestId', 'revision', 'config'].includes(k)) ||
    typeof requestId !== 'string' ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(requestId) ||
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 0
  )
    throw invalid('设置请求无效，请刷新后重试。')
  const config = input === null ? null : validatePersonalModel(input)
  const digest = await sha256Hex(canonicalJson({ revision, config }))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const secret = config
    ? encode(
        await crypto.subtle.encrypt(
          { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(userId) },
          await encryptionKey(env),
          new TextEncoder().encode(config.key),
        ),
      )
    : undefined
  return storage.transactionSync(() => {
    assertOwner()
    const prev = storage.kv.get<Stored>(SETTINGS)
    if (prev && prev.requestId === requestId) {
      if (prev.digest !== digest) throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', '设置请求内容已变化。')
      return modelStatus(storage.kv)
    }
    if ((prev?.revision ?? 0) !== revision)
      throw new ApiError(409, 'REVISION_CONFLICT', '配置已在其他页面更改，请重新载入。')
    const entry: Stored = {
      revision: revision + 1,
      recoveryEpoch,
      requestId,
      digest,
      config: config
        ? {
            protocol: config.protocol,
            baseUrl: config.baseUrl,
            model: config.model,
            lastFour: config.key.slice(-4),
          }
        : null,
    }
    if (secret) {
      entry.secret = secret
      entry.iv = encode(iv)
    }
    storage.kv.put(SETTINGS, entry)
    return modelStatus(storage.kv)
  })
}
export async function readModelForMatter(
  kv: KV,
  env: Env,
  userId: string,
  matterId: string,
): Promise<{ source: 'team'; testInviteId?: string } | { source: 'personal'; config: PersonalModel | null }> {
  const funding = kv.get<true | string>(paidMarker(matterId))
  if (!funding) return { source: 'team' }
  if (typeof funding === 'string') {
    const grant = await activeTesterGrant(kv, env, userId)
    return grant?.id === funding ? { source: 'team', testInviteId: grant.id } : { source: 'personal', config: null }
  }
  const entry = kv.get<Stored>(SETTINGS)
  if (!entry?.config || !deepSeekEndpoint(entry.config.protocol, entry.config.baseUrl) || !entry.secret || !entry.iv)
    return { source: 'personal', config: null }
  const raw = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: bytes(entry.iv), additionalData: new TextEncoder().encode(userId) },
    await encryptionKey(env),
    bytes(entry.secret),
  )
  const { baseUrl, model } = entry.config
  return { source: 'personal', config: { protocol: 'chat', baseUrl, model, key: new TextDecoder().decode(raw) } }
}
