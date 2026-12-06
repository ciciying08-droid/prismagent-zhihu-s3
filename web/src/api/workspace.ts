import type { ClientMatterEvent, ClientView, PrismClient } from './client'
import { ApiError, isStartupNetworkError } from './remote'

export function observeWorkspace<V extends ClientView>(
  api: Pick<PrismClient<V, ClientMatterEvent>, 'openWorkspace' | 'read' | 'subscribe'>,
  update: (view: V) => void,
  reportError: (message: string) => void,
  reportRetry: (message: string) => void,
) {
  const controller = new AbortController()
  const { signal } = controller
  let unsubscribe: (() => void) | undefined

  const refresh = async () => {
    const view = await api.read()
    if (!signal.aborted) update(view)
  }

  const openWorkspace = api.openWorkspace
  if (openWorkspace) {
    const open = async () => {
      try {
        const view = await openWorkspace.call(api, attempt => {
          reportRetry(`网络较慢，正在重试…（第 ${attempt} 次）`)
        }, signal)
        if (signal.aborted) return
        update(view)
      } catch (error) {
        if (!signal.aborted) {
          if (isStartupNetworkError(error)) reportError('网络连接不稳定，请检查网络后重试。')
          else if (error instanceof ApiError && error.status === 401) reportError('访客会话已失效，请重新打开。')
          else reportError('暂时无法打开访客工作区，请稍后重试。')
        }
        return
      }
      // Refresh failures are handled by the subscription, after the workspace has opened.
      unsubscribe = api.subscribe?.(refresh)
    }
    void open()
  } else {
    const read = () => refresh().catch(error => { if (!signal.aborted) reportError(String(error)) })
    void read()
    unsubscribe = api.subscribe?.(read)
  }
  return () => {
    controller.abort()
    unsubscribe?.()
  }
}
