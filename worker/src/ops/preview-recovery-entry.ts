import { WorkerEntrypoint } from 'cloudflare:workers'
import type { Env } from '../env'
import type { MatterDO } from '../do/matter'
import type { VisitorDO } from '../do/visitor'
import { previewPitrEnabled, recoveryMetrics } from './recovery-access'
import type { EarlyPoint, RestoreStage } from './preview-pitr'

// A named service-binding entrypoint. The public Pages site only binds the default fetch entrypoint.
export class PreviewRecovery extends WorkerEntrypoint<Env> {
  #metrics() {
    if (!previewPitrEnabled(this.env)) throw Error('Preview PITR is disabled')
    return recoveryMetrics(this.env)
  }

  async markEarly(userId: string, matterId: string): Promise<EarlyPoint | null> { return this.#metrics().markPreviewEarly(userId, matterId) }
  async cleanupPoint(userId: string) { return this.#metrics().previewCleanupPoint(userId) }
  async isolate(userId: string) { return this.#metrics().isolateLocalVisitor(userId) }
  async capture(userId: string, lock: string) { return this.#metrics().captureLocalRecovery(userId, lock) }
  async manifest(userId: string, lock: string) {
    const result = await this.#metrics().previewManifest(userId, lock)
    return result && { generation: result.generation, objects: result.objects.map(p => ({ ...p })) }
  }
  async manifestJson(userId: string, lock: string) {
    return JSON.stringify(await this.manifest(userId,lock))
  }
  async release(userId: string, lock: string) { return this.#metrics().releaseLocalRecovery(userId, lock) }

  #object(userId: string, kind: 'visitor' | 'matter', name: string) {
    this.#metrics()
    if (kind === 'visitor' && name === userId) return (this.env.VISITORS as DurableObjectNamespace<VisitorDO>).getByName(name)
    if (kind === 'matter') return (this.env.MATTERS as DurableObjectNamespace<MatterDO>).getByName(name)
    throw Error('Invalid recovery object')
  }

  async inspect(userId: string, lock: string, kind: 'visitor' | 'matter', name: string) {
    return this.#object(userId, kind, name).inspectPreviewPoint(userId, lock)
  }

  async restore(userId: string, lock: string, kind: 'visitor' | 'matter', name: string, stage: RestoreStage) {
    return this.#object(userId, kind, name).restorePreviewPoint(userId, lock, stage)
  }
}
