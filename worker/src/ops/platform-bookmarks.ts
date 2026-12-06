// Miniflare has no PITR log. Only this boundary is replaced during local rehearsals.
export async function currentBookmark(storage: DurableObjectStorage): Promise<string> {
  await storage.sync()
  const bookmark = await storage.getCurrentBookmark()
  if (!bookmark) throw Error('Missing platform bookmark')
  return bookmark
}

export async function scheduleRestore(ctx: DurableObjectState, bookmark: string): Promise<void> {
  await ctx.storage.onNextSessionRestoreBookmark(bookmark)
  ctx.abort()
}
