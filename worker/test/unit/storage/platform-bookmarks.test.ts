import { expect, it, vi } from 'vitest'
import { currentBookmark, scheduleRestore } from '../../../src/ops/platform-bookmarks'
import { previewPitrEnabled } from '../../../src/ops/recovery-access'

it('flushes the latest writes before taking the native bookmark', async () => {
  const order: string[] = []
  const store = { sync: async () => { order.push('sync') }, getCurrentBookmark: async () => { order.push('capture'); return 'b' } }
  expect(await currentBookmark(store as unknown as DurableObjectStorage)).toBe('b')
  expect(order).toEqual(['sync', 'capture'])
  store.getCurrentBookmark = async () => ''
  await expect(currentBookmark(store as unknown as DurableObjectStorage)).rejects.toThrow()
})

it('restarts only after the platform confirms the requested restore', async () => {
  const order: string[] = []
  const ctx = { storage: { onNextSessionRestoreBookmark: async (b: string) => { order.push(b); return 'undo' } },
    abort: vi.fn(() => { order.push('restart') }) }
  await scheduleRestore(ctx as unknown as DurableObjectState, 'bookmark-a')
  expect(order).toEqual(['bookmark-a', 'restart'])
  ctx.storage.onNextSessionRestoreBookmark = async () => { throw Error('platform unavailable') }
  await expect(scheduleRestore(ctx as unknown as DurableObjectState, 'bookmark-b')).rejects.toThrow('platform unavailable')
  expect(ctx.abort).toHaveBeenCalledTimes(1)
})

it('allows platform PITR only on the explicitly enabled fake preview', () => {
  const preview = { MODEL_MODE: 'fake', ZHIHU_MODE: 'fake', PREVIEW_PITR: '1' }
  expect(previewPitrEnabled(preview)).toBe(true)
  for (const difference of [{ PREVIEW_PITR: undefined }, { MODEL_MODE: 'live' }, { ZHIHU_MODE: 'live' }, { LOCAL_RECOVERY: '1' }]) {
    expect(previewPitrEnabled({ ...preview, ...difference })).toBe(false)
  }
})
