import { DEEPSEEK_ONLY_MESSAGE, deepSeekEndpoint } from '@prism/shared'

export type ModelConfig = { protocol: 'chat'; baseUrl: string; model: string; key: string }
export type ModelDescription = Omit<ModelConfig, 'key'> & { lastFour: string }
export type ModelStatus = {
  remaining: number
  testerUntil?: number
  config: ModelDescription | null
  revision: number
  generation?: string
}
export type ModelChange = { config: ModelConfig | null; revision: number; requestId: string }
export type ModelService = (change?: ModelChange, generation?: string) => Promise<ModelStatus>
const demoModelStorage = 'prismagent.demo.model-settings.v1'
export const personalModelRequired = '免费体验已用完，请在个人中心配置个人 API 后创建新事项。'
export function demoModelStatus(used = 0): ModelStatus {
  const stored = JSON.parse(localStorage.getItem(demoModelStorage) ?? 'null')
  const config = stored?.config
  return { remaining: Math.max(0, 2 - used), revision: stored?.revision ?? 0,
    config: config && deepSeekEndpoint(config.protocol, config.baseUrl) ? config : null }
}
export function clearDemoModel() {
  localStorage.removeItem(demoModelStorage)
}
export function admitDemoMatter(state: { demoFreeUsed?: number }) {
  const used = state.demoFreeUsed ?? 0
  if (used < 2) state.demoFreeUsed = used + 1
  else if (!demoModelStatus(used).config) throw Error(personalModelRequired)
}
export function saveDemoModel(change: ModelChange, used: number): Promise<ModelStatus> {
  const write = () => {
    const prev = demoModelStatus(used)
    if (prev.revision !== change.revision) throw Error('配置已更改，请重新载入。')
    const v = change.config
    if (v && !deepSeekEndpoint(v.protocol, v.baseUrl)) throw Error(DEEPSEEK_ONLY_MESSAGE)
    const config = v
      ? { baseUrl: v.baseUrl, protocol: v.protocol, model: v.model, lastFour: v.key.slice(-4) }
      : null
    localStorage.setItem(demoModelStorage, JSON.stringify({ revision: prev.revision + 1, config }))
    return demoModelStatus(used)
  }
  return navigator.locks ? navigator.locks.request(demoModelStorage, write) : Promise.resolve().then(write)
}
