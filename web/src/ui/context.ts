import { createContext, useContext } from 'react'
import type { AnyPrismClient, ClientReply, ClientView, Command } from '../api/client'
import type { RuleMatter, Page } from '@prism/shared/domain/types'
import type { ConditionSuggestions } from '../api/conditionView'

type Matter = RuleMatter & ConditionSuggestions

export interface Session {
  view: ClientView
  /** 当前事项：来自事项订阅，所有页面共用 */
  m: Matter | undefined
  api: AnyPrismClient
  run: (command: Command, expectedRevision?: number) => Promise<ClientReply | undefined>
  refreshMatter: (signal: AbortSignal) => Promise<Matter>
  notify: (text: string) => void
  history: (tab?: 'saved' | 'drafts' | 'profiles' | 'experiments') => void
  judge: () => void
  /** 以下是纯界面状态，留在前端本地 */
  page: Page
  go: (page: Page) => void
  open: (id: string, page?: Page) => void
  home: () => void
  resumeDraft?: () => void
  expanded: boolean
  expand: () => void
  /** 以下为队友 v2 外壳提供 */
  navigate?: (kind: 'explore' | 'lab' | 'time' | 'profile') => void
  assistant?: () => void
  routeLayer?: number | null
  openLayer?: (index: number) => void
  /** 个人中心与认知资产（队友 v2）；类型先放宽，后续随 v2 改成 TSX 时收紧 */
  assetTarget?: any
  openAsset?: (asset: any) => void
  appearance?: any
  setMotionLevel?: (level: 'full' | 'soft' | 'simple') => void
  resetProfileRoute?: (message?: string) => void
}
export const SessionContext = createContext<Session | null>(null)
export function useSession() {
  return useContext(SessionContext)!
}
/**
 * v2 页面（剖面、岔路、个人中心）由 V2App 提供全部字段；剖面与岔路只在有当前事项时渲染，
 * 所以这里把 m 和 v2 专用字段视为必有。
 */
export type V2Session = Omit<Session, 'm'> &
  Required<
    Pick<
      Session,
      'navigate' | 'assistant' | 'openLayer' | 'openAsset' | 'setMotionLevel' | 'resetProfileRoute'
    >
  > & { m: Matter; routeLayer: number | null }
export const useV2Session = () => useContext(SessionContext) as unknown as V2Session
