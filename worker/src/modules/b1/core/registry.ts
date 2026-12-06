import type { CommandContext, CommandResult } from './command'

export type MatterCommandHandler = (context: CommandContext) => CommandResult

const matterHandlers = new Map<string, MatterCommandHandler>()

/**
 * T06–T09 在模块初始化时注册命令；T04a 负责统一的事务、幂等、seq 与事件提交。
 * 同名重复注册视为装配错误，避免两个模块悄悄覆盖。
 */
export function registerMatterCommand(type: string, handler: MatterCommandHandler): void {
  if (matterHandlers.has(type)) throw new Error(`duplicate matter command handler: ${type}`)
  matterHandlers.set(type, handler)
}

export function runRegisteredMatterCommand(type: string, context: CommandContext): CommandResult | undefined {
  return matterHandlers.get(type)?.(context)
}
