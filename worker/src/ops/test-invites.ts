import type { Env } from '../env'
import type { MetricsDO } from '../do/metrics'

export type PreviewInvite = { id: string; expiresAt: number }
export const testerGrantKey = 'model-access:preview-tester'
export const testerCapacity = 12
const domain = 'prismagent/preview-test-invite/'
const encoder = new TextEncoder()
const ticketPattern = /^v1\.([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})\.(\d{13})\.([a-f0-9]{64})$/

async function key(secret: string, usage: 'sign' | 'verify') {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [usage])
}

// Signing is used only by the operator's local tool. The Worker exposes verification.
export async function signPreviewInvite(secret: string, origin: string, expiresAt: number) {
  if (!secret || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) throw Error('Invalid invitation expiry or key')
  const payload = 'v1.' + crypto.randomUUID() + '.' + expiresAt
  const mac = await crypto.subtle.sign('HMAC', await key(secret, 'sign'), encoder.encode(domain + origin + '/' + payload))
  const hex = Array.from(new Uint8Array(mac), byte => byte.toString(16).padStart(2, '0')).join('')
  return payload + '.' + hex
}

export async function verifyPreviewInvite(secret: string | undefined, origin: string, token: unknown): Promise<PreviewInvite | null> {
  if (!secret || typeof token !== 'string' || token.length > 128) return null
  const match = ticketPattern.exec(token)
  if (!match || Number(match[2]) <= Date.now()) return null
  const signature = Uint8Array.from(match[3].match(/../g)!, pair => parseInt(pair, 16))
  const payload = token.slice(0, token.lastIndexOf('.'))
  const valid = await crypto.subtle.verify('HMAC', await key(secret, 'verify'), signature, encoder.encode(domain + origin + '/' + payload))
  return valid ? { id: match[1], expiresAt: Number(match[2]) } : null
}

export function testerRegistry(env: Env, id: string) {
  return (env.METRICS as DurableObjectNamespace<MetricsDO>).getByName('preview-test-invite:' + id, { locationHint: 'apac' })
}

export async function activeTesterGrant(kv: DurableObjectStorage['kv'], env: Env, owner: string) {
  if (env.PREVIEW_TEST_INVITES !== '1') return null
  const grant = kv.get<PreviewInvite>(testerGrantKey)
  if (!grant || grant.expiresAt <= Date.now()) return null
  return await testerRegistry(env, grant.id).hasPreviewTester(owner) ? grant : null
}
