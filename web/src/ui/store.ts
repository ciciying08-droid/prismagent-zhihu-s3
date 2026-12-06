/** 只在本次浏览会话里记住的界面状态（已展开的事项、已提醒过的离开提示）。 */
export const store = {
  get(k: string): string[] {
    try {
      return JSON.parse(sessionStorage.getItem(k) || '[]')
    } catch {
      return []
    }
  },
  add(k: string, v: string) {
    try {
      sessionStorage.setItem(k, JSON.stringify([...new Set([...store.get(k), v])]))
    } catch {
      /* 本地存储不可用时只在本次页面内生效 */
    }
  },
}
