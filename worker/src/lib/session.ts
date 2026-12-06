import { SESSION_COOKIE as SESSION_COOKIE_CONFIG } from '@prism/shared'
import type { Env } from '../env'

export const SESSION_COOKIE = SESSION_COOKIE_CONFIG.name
const MAX_AGE_SECONDS = SESSION_COOKIE_CONFIG.maxAgeDays * 24 * 60 * 60
const SESSION_PATTERN = /^([0-9a-f-]{36})\.(\d{1,16})\.([A-Za-z0-9_-]{20,})$/u

function secret(env: Env): string {
  if (env.SESSION_HMAC_KEY) return env.SESSION_HMAC_KEY
  // 只允许本地 fake 环境使用固定测试密钥；线上必须配置 Secret。
  if (env.MODEL_MODE === 'fake') return 'prismagent-local-fake-session-key'
  throw new Error('SESSION_HMAC_KEY is required')
}

function base64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

function fromBase64Url(value: string): Uint8Array {
  const padded = value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (value.length % 4)) % 4)
  const binary = atob(padded)
  return Uint8Array.from(binary, (character) => character.charCodeAt(0))
}

async function sign(value: string, env: Env): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret(env)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value))
  return base64Url(new Uint8Array(signature))
}

function constantTimeEqual(left: string, right: string): boolean {
  const a = new TextEncoder().encode(left)
  const b = new TextEncoder().encode(right)
  if (a.length !== b.length) return false
  let difference = 0
  for (let index = 0; index < a.length; index++) difference |= a[index] ^ b[index]
  return difference === 0
}

export interface Session {
  userId: string
  issuedAt: number
}

export async function issueSession(userId: string, env: Env, now = Date.now()): Promise<{ cookie: string; value: string }> {
  const payload = `${userId}.${now}`
  const value = `${payload}.${await sign(payload, env)}`
  const cookie = `${SESSION_COOKIE}=${value}; HttpOnly; Secure; SameSite=${SESSION_COOKIE_CONFIG.sameSite}; Path=${SESSION_COOKIE_CONFIG.path}; Max-Age=${MAX_AGE_SECONDS}`
  return { cookie, value }
}

export async function verifySession(cookieValue: string | null, env: Env, now = Date.now()): Promise<Session> {
  if (!cookieValue) throw new Error('missing session')
  const match = SESSION_PATTERN.exec(cookieValue)
  if (!match) throw new Error('malformed session')
  const [, userId, issuedAt, signature] = match
  const issued = Number(issuedAt)
  if (!Number.isSafeInteger(issued) || issued > now + 60_000 || issued < now - MAX_AGE_SECONDS * 1000) throw new Error('expired session')
  if (!constantTimeEqual(signature, await sign(`${userId}.${issuedAt}`, env))) throw new Error('bad signature')
  return { userId, issuedAt: issued }
}

export function parseCookie(header: string | null): Record<string, string> {
  const result: Record<string, string> = {}
  if (!header) return result
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index < 1) continue
    result[part.slice(0, index).trim()] = part.slice(index + 1).trim()
  }
  return result
}

export function sessionCookieHeader(header: string | null): string | null {
  return parseCookie(header)[SESSION_COOKIE] ?? null
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=${SESSION_COOKIE_CONFIG.sameSite}; Path=${SESSION_COOKIE_CONFIG.path}; Max-Age=0`
}

export { fromBase64Url }
