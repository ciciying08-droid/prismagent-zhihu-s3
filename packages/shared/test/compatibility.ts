// 只参与测试项目的 tsc 检查。web 和 shared 均从各自的公开入口取类型。
import type * as Shared from '@prism/shared'
import type * as Wire from '../../../web/src/api/wire'
import type { MatterEvent as WebEvent } from '../../../web/src/api/client'
import type { Matter, Message, Clue } from '../../../web/src/domain/types'

type Command = Wire.CommandEnvelope['command']
type Envelope = Shared.CommandEnvelope<Command>
// 03 §12：只复用 web 中属于线上协议的字段，另加入服务端下发的模式和主张修订号。
type WireMatter = Pick<Matter, keyof Matter & WireFields> & {
  modelMode: Shared.ModelMode
  topicRevision: number
}
type MatterEvent = Shared.MatterEvent<WireMatter, Message, Clue>
type WireSnapshot = Extract<MatterEvent, { type: 'snapshot' }>
type Fits<A, B> = [A] extends [B] ? true : false
type Both<A, B> = [Fits<A, B>, Fits<B, A>]
type Check<T extends true> = T
type Compatible<T extends [true, true]> = T

type CompatibilityChecks = [
  Compatible<Both<Envelope, Wire.CommandEnvelope>>,
  Compatible<Both<Shared.CommandData, Wire.CommandData>>,
  Compatible<Both<Shared.ApiErrorBody, Wire.ApiErrorBody>>,
  Compatible<Both<Shared.WorkspaceEvent, Wire.WorkspaceEvent>>,
  Compatible<Both<Shared.CommandName, Command['type']>>,
  Compatible<Both<WireSnapshot['matter'], WireMatter>>,
  // 旧 web patch 只能替换字段；消息、文本、节点、gone 仍与线上事件双向兼容。
  Check<Fits<Extract<WebEvent, { type: 'patch' }>, Extract<MatterEvent, { type: 'patch' }>>>,
  Compatible<Both<Exclude<WebEvent, { type: 'snapshot' | 'patch' }>, Exclude<MatterEvent, { type: 'snapshot' | 'patch' | 'thinking' }>>>,
]

const configure = {
  requestId: '0195684b-e000-7000-8000-000000000001',
  command: {
    type: 'configure',
    routes: [{ id: 'r1', text: '直接就业' }, { id: 'r2', text: '继续深造' }],
    conditions: [{ id: 'c1', label: '有带教', values: ['否', '是'], verified: null }],
  },
} satisfies Envelope & Wire.CommandEnvelope

const receipt = { seq: 12, revision: 3 } satisfies Shared.CommandData & Wire.CommandData
const configured = {
  type: 'patch', seq: 12,
  set: { routes: configure.command.routes, conditions: configure.command.conditions,
    reasons: [], metrics: {}, labReady: true, setup: null },
} satisfies MatterEvent

type PatchOf<M> = Extract<Shared.MatterEvent<M>, { type: 'patch' }>['set']
type PatchSet = PatchOf<WireMatter>
type DefaultSet = Extract<Shared.MatterEvent, { type: 'patch' }>['set']

const clearMaterial: PatchSet = { missingMaterial: null }
const materialAvailable: PatchSet = { missingMaterial: false }
const replaceLayers: PatchSet = {
  geoV2: { started: true, explored: [], annotations: {} },
  labV2: { custom: [], values: {}, baseline: {} },
  metrics: { weeks: null },
}
// 按 04 §3.2 写出线上字段；前端 Matter 的新增属性不能改变这里的期望。
type WireFields =
  | 'id' | 'seq' | 'topic' | 'topicRevision' | 'scenario' | 'updated' | 'draft' | 'known' | 'knownNotes' | 'profiles' | 'modelMode'
  | 'dialogue' | 'messages' | 'allowance' | 'understanding' | 'understandingReason' | 'understandingEnough' | 'loss' | 'status' | 'missingMaterial' | 'clues'
  | 'cursor' | 'generating' | 'routes' | 'conditions' | 'facts' | 'setup' | 'labReady' | 'values'
  | 'metrics' | 'reasons' | 'pins' | 'corrections' | 'audit' | 'references' | 'returnFromLab'
  | 'routeLedger' | 'labEntry'
  | 'boardCarry' | 'geoV2' | 'labV2' | 'pendingChanges' | 'labCandidates' | 'generation'
type UiMatter = Matter & { panelOpen: boolean }
interface SetupDto {
  routes: readonly { id: string; text: string }[]
  conditions: readonly []
}
declare const setupDto: SetupDto
declare const messages: readonly Message[]
const defaultDto: DefaultSet = { setup: setupDto, messages, generation: { A2: 'done' } }
type DefaultPatchChecks = [
  Compatible<Both<keyof DefaultSet, WireFields>>,
  Compatible<Both<keyof PatchOf<UiMatter>, (keyof UiMatter & WireFields) | 'topicRevision'>>,
  Check<Fits<MatterEvent, Shared.MatterEvent>>,
]
type DefaultSnapshot = Extract<Shared.MatterEvent, { type: 'snapshot' }>['matter']
const wireMatter = {
  id: '0195684b-e000-7000-8000-000000000001', seq: 21, topic: '是否读研', topicRevision: 3,
  scenario: 'research', updated: 1, draft: true, modelMode: 'live', known: {}, profiles: [],
  dialogue: [], messages: [], allowance: 20, loss: '', clues: [], cursor: 0, generating: false,
  status: '', routes: [], conditions: [], facts: {}, labReady: false, values: {}, metrics: {},
  reasons: [], pins: [], corrections: [], audit: [], references: [], returnFromLab: false, boardCarry: [],
} satisfies WireMatter
const snapshot = { type: 'snapshot', seq: wireMatter.seq, matter: wireMatter } satisfies WireSnapshot
const { topicRevision, ...unversionedMatter } = snapshot.matter
const claimPatch = { topic: '新主张', known: { topic: '新主张' }, topicRevision: 2 } satisfies
  DefaultSet & Required<Pick<PatchSet, 'topic' | 'known' | 'topicRevision'>>
// @ts-expect-error 其余字段完整，缺少 topicRevision 的旧快照仍应拒绝。
const oldSnapshot: WireSnapshot = { ...snapshot, matter: unversionedMatter }
// @ts-expect-error 默认快照同样要求 topicRevision。
const unversionedSnapshot: DefaultSnapshot = { topic: '初始主张' }
// @ts-expect-error topicRevision 不能删除。
const clearTopicRevision: DefaultSet = { topicRevision: null }
// @ts-expect-error 线上修订号为数值。
const invalidTopicRevision: DefaultSet = { topicRevision: '2' }

const defaultPatch: DefaultSet = { setup: null, missingMaterial: null, status: '完成' }
// @ts-expect-error seen 由前端本地维护。
const defaultSeen: DefaultSet = { seen: [] }
// @ts-expect-error versionCount 由工作区版本现算。
const typedVersionCount: PatchSet = { versionCount: 1 }
// @ts-expect-error 新增 UI 属性不能进入传输契约。
const panelPatch: PatchOf<UiMatter> = { panelOpen: true }
// @ts-expect-error status 不在删除清单内。
const clearStatus: DefaultSet = { status: null }
const clearGeneration: DefaultSet = { generation: null }
const clearTypedGeneration: PatchOf<{ generation?: unknown }> = { generation: null }
// @ts-expect-error 域类型将 missingMaterial 声明为必带时，该键须保留。
const clearRequiredMaterial: PatchOf<{ missingMaterial: boolean | undefined }> = { missingMaterial: null }
// @ts-expect-error BigInt 无法作为 JSON 字段值。
const bigintPatch: DefaultSet = { allowance: 1n }
// @ts-expect-error 函数无法作为 JSON 字段值。
const functionPatch: DefaultSet = { setup: () => setupDto }
const clearGeo: PatchSet = { geoV2: null }
// @ts-expect-error labRemove 发送清理后的快照。
const clearLab: PatchSet = { labV2: null }
// @ts-expect-error 允许 undefined 的必带键仍须保留。
const clearMarker: PatchOf<{ marker: string | undefined }> = { marker: null }
// @ts-expect-error 即使在清单内，具体域声明为必带的键仍须保留。
const clearRequiredSetup: PatchOf<{ setup: string | undefined }> = { setup: null }
// @ts-expect-error 域类型自身允许 null 也不能把它作为未列入清单的删除指令。
const clearNullableValue: PatchOf<{ status?: string | null }> = { status: null }
const clearDefaultLayer: DefaultSet = { setup: null, geoV2: null }
// @ts-expect-error 默认域的顶层键来自 03 §12。
const clearDefaultMarker: DefaultSet = { marker: null }
// @ts-expect-error messages 必须保留为消息数组。
const missingMessages: PatchSet = { messages: null }
// @ts-expect-error id 是必填字符串。
const missingId: PatchSet = { id: null }
// @ts-expect-error seq 是必填数值。
const missingSeq: PatchSet = { seq: null }
// @ts-expect-error setup 可整体删除，但其内部 routes 必须是数组。
const missingNestedRoutes: PatchSet = { setup: { conditions: [], routes: null } }
// @ts-expect-error 未指定域类型时，set 仍须是字符串键对象。
const numericSet: DefaultSet = 1
// @ts-expect-error 字符串不能作为 set。
const textSet: DefaultSet = 'setup'
// @ts-expect-error 数组不能作为 set。
const arraySet: DefaultSet = []

const workspace = { type: 'workspace', seq: 7, changed: ['matters'] } satisfies Shared.WorkspaceEvent & Wire.WorkspaceEvent
// worker/src/index.ts 的 404 JSON 是内联返回值，当前没有独立导出的错误体类型。
const notFound = {
  ok: false, traceId: 'trace-404', error: { code: 'NOT_FOUND', message: '找不到该接口。' },
} satisfies Shared.ApiResponse
const webError: Wire.ApiErrorBody = notFound.error
