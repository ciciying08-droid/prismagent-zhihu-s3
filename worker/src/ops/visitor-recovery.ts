interface Boundary {
  version: 1
  verifiedAt: number | null
  generation: number
  initializedAt: number
  lastCompletedAt: number | null
  operation?: { id: string; allData: boolean; pending: boolean }
}

/** MetricsDO 内部恢复界限。实际对象清单和点位校验由 T04b 在维护锁内提供。 */
export class VisitorRecovery {
  constructor(private readonly storage: DurableObjectStorage) {}

  initialize(userId: string, baselineAt: number): void {
    if (!validTimestamp(baselineAt) || baselineAt > Date.now()) throw new Error('metrics: invalid visitor baseline')
    const key = `boundary:${userId}`
    this.storage.transactionSync(() => {
      if (this.storage.kv.get(key) || this.isDeleted(userId)) return
      this.storage.kv.put(key, { version: 1, generation: 0, initializedAt: baselineAt, verifiedAt: null, lastCompletedAt: null } satisfies Boundary)
    })
  }

  /** 由 T04b 在维护锁内核实独立的清洁基线后调用。 */
  verifyBaseline(userId: string, generation: number, verifiedAt: number): boolean {
    const key = `boundary:${userId}`
    return this.storage.transactionSync(() => {
      const current = this.getBoundary(key)
      if (!current || this.isDeleted(userId) || current.generation !== generation || current.operation?.pending ||
        !validTimestamp(verifiedAt) || verifiedAt > Date.now() ||
        verifiedAt < Math.max(current.verifiedAt ?? current.initializedAt, current.lastCompletedAt ?? 0)) return false
      this.storage.kv.put(key, { ...current, verifiedAt })
      return true
    })
  }

  begin(userId: string, operationId: string, expectedGeneration: number, allData: boolean): number | null {
    const key = `boundary:${userId}`
    return this.storage.transactionSync(() => {
      const current = this.getBoundary(key)
      if (!current || this.isDeleted(userId)) return null
      const nextGeneration = expectedGeneration + 1
      if (current.generation === nextGeneration && current.operation?.id === operationId) {
        return current.operation.allData === allData ? current.generation : null
      }
      if (current.generation !== expectedGeneration || current.operation?.pending ||
        !Number.isSafeInteger(nextGeneration) || !operationId || current.operation?.id === operationId) return null

      this.storage.kv.put(key, {
        ...current,
        generation: nextGeneration,
        operation: { id: operationId, allData, pending: true },
      } satisfies Boundary)
      return nextGeneration
    })
  }

  complete(userId: string, operationId: string, generation: number): boolean {
    const key = `boundary:${userId}`
    return this.storage.transactionSync(() => {
      const current = this.getBoundary(key)
      if (!current || current.generation !== generation || current.operation?.id !== operationId) return false
      if (this.isDeleted(userId)) return current.operation.allData && !current.operation.pending
      if (!current.operation.pending) return true

      const completedAt = Math.max(Date.now(), current.lastCompletedAt ?? current.initializedAt, current.verifiedAt ?? 0)
      if (current.operation.allData) {
        this.storage.kv.delete('preview-early:' + userId)
        this.storage.sql.exec('INSERT OR IGNORE INTO deleted_visitor (user_id, deleted_at) VALUES (?, ?)', userId, completedAt)
      }
      this.storage.kv.put(key, {
        ...current,
        lastCompletedAt: completedAt,
        operation: { ...current.operation, pending: false },
      } satisfies Boundary)
      return true
    })
  }

  mayRecover(
    userId: string, generation: number, expectedObjectIds: readonly string[], actualPoints: ReadonlyMap<string, number>,
  ): boolean {
    const current = this.getBoundary(`boundary:${userId}`)
    if (!current || current.generation !== generation || current.operation?.pending || this.isDeleted(userId) || current.verifiedAt === null) return false

    const expected = new Set(expectedObjectIds)
    if (expected.size === 0 || expected.size !== expectedObjectIds.length || expected.size !== actualPoints.size) return false
    const boundaryAt = Math.max(current.lastCompletedAt ?? 0, current.verifiedAt)
    const now = Date.now()
    return expectedObjectIds.every(id => {
      const point = actualPoints.get(id)
      return validTimestamp(point) && point > boundaryAt && point <= now
    })
  }

  state(userId: string) {
    const boundary = this.getBoundary('boundary:' + userId)
    const status = this.isDeleted(userId) ? 'deleted' : this.storage.kv.get('maintenance:' + userId) ? 'isolated'
      : !boundary ? 'unknown' : 'open'
    const epoch = this.storage.kv.get<number>('recovery-epoch:' + userId) ?? 0
    return { status, epoch, generation: boundary?.generation ?? null, operation: boundary?.operation }
  }

  private getBoundary(key: string): Boundary | undefined {
    const current = this.storage.kv.get<Boundary>(key)
    if (!current || current.version !== 1 || !validTimestamp(current.generation) ||
      !validTimestamp(current.initializedAt) ||
      (current.verifiedAt !== null && (!validTimestamp(current.verifiedAt) || current.verifiedAt < current.initializedAt)) ||
      (current.lastCompletedAt !== null && (!validTimestamp(current.lastCompletedAt) || current.lastCompletedAt < current.initializedAt))) return undefined
    const operation = current.operation
    if (operation === undefined) {
      return current.generation === 0 && current.lastCompletedAt === null ? current : undefined
    }
    if (current.generation === 0 || typeof operation.id !== 'string' || !operation.id ||
      typeof operation.pending !== 'boolean' || typeof operation.allData !== 'boolean' ||
      (!operation.pending && current.lastCompletedAt === null)) return undefined
    return current
  }

  private isDeleted(userId: string): boolean {
    return this.storage.sql.exec('SELECT 1 FROM deleted_visitor WHERE user_id = ?', userId).toArray().length !== 0
  }
}

function validTimestamp(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0
}
