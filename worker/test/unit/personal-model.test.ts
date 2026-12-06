import { expect, it } from 'vitest'
import { validatePersonalModel } from '../../src/modules/model-access/settings'

const config = { protocol: 'chat', baseUrl: 'https://api.deepseek.com/v1', model: 'legacy-name', key: 'fixture-key' }

it('accepts an official DeepSeek Chat Completions configuration', () => {
  expect(validatePersonalModel(config)).toEqual(config)
})

it.each([
  ['chat', 'https://api.moonshot.cn/v1'],
  ['chat', 'https://api.deepseek.com.example.org'],
  ['responses', 'https://api.deepseek.com'],
  ['anthropic', 'https://api.deepseek.com'],
  ['gemini', 'https://api.deepseek.com'],
  ['chat', 'http://api.deepseek.com'],
  ['chat', 'blob:https://api.deepseek.com/fixture'],
  ['chat', 'https://api.deepseek.com:8443'],
  ['chat', 'https://name:password@api.deepseek.com'],
  ['chat', 'https://api.deepseek.com?key=example'],
])('rejects %s at %s with the public DeepSeek-only error', (protocol, baseUrl) => {
  expect(() => validatePersonalModel({ ...config, protocol, baseUrl })).toThrow(expect.objectContaining({
    status: 400,
    code: 'INVALID_ARGUMENT',
    message: '目前个人 API 仅支持 DeepSeek 官方接口（https://api.deepseek.com）。',
  }))
})
