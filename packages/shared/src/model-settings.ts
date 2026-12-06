export const DEEPSEEK_API_URL = 'https://api.deepseek.com'
export const DEEPSEEK_ONLY_MESSAGE = '目前个人 API 仅支持 DeepSeek 官方接口（https://api.deepseek.com）。'

// The shared package is compiled without DOM or Node types.
type ParsedUrl = { href: string; protocol: string; origin: string; username: string; password: string; search: string; hash: string }

/** Accept legacy official endpoint paths such as /v1. The runtime uses its own fixed path. */
export function deepSeekEndpoint(protocol: unknown, baseUrl: unknown): string | null {
  if (protocol !== 'chat' || typeof baseUrl !== 'string' || baseUrl.length > 1000) return null
  try {
    const { URL } = globalThis as unknown as { URL: new (input: string) => ParsedUrl }
    const url = new URL(baseUrl)
    return url.protocol === 'https:' && url.origin === DEEPSEEK_API_URL &&
      !url.username && !url.password && !url.search && !url.hash
      ? url.href.replace(/\/+$/, '')
      : null
  } catch {
    return null
  }
}
