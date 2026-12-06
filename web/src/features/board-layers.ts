import type { OfflineClue, Slot } from '@prism/shared/domain/types'

const projectedLayers = new Map([
  ['claim', 0], ['evidence', 1], ['assumption', 2], ['blindspot', 3], ['variable', 4],
])

type PendingClue = Pick<OfflineClue, 'id' | 'missingSlot'>
type LayerClue = Pick<OfflineClue, 'id' | 'missingSlot' | 'layer' | 'ref' | 'said' | 'condition' | 'kind'>

export function pendingSlotOf(clue: PendingClue): Slot | undefined {
  if (clue.missingSlot) return clue.missingSlot
  if (clue.id.startsWith('missing-')) return clue.id.slice('missing-'.length) as Slot
}

export const isPending = (clue: PendingClue) => pendingSlotOf(clue) !== undefined

export function layerOf(clue: LayerClue): number | null {
  const slot = pendingSlotOf(clue)
  if (slot !== undefined) return slot === 'experience' ? 1 : 0
  const projected = clue.layer && projectedLayers.get(clue.layer)
  if (typeof projected === 'number') return projected
  // Old snapshots and offline examples may omit the projected layer.
  if (clue.ref || clue.said) return 0
  if (clue.kind === '可以试做') return null
  if (clue.kind === '可选方向') return 0
  if (clue.condition) return 4
  if (clue.kind === '可能没想到') return 3
  return 2
}
