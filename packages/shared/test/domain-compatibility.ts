import type {
  Clue, Condition, Generation, Matter, MatterSummary, OfflineReflection, Profile,
  Reason, Reflection, Version, Workspace,
} from '../src/domain/types.ts'

type Assert<T extends true> = T
type Editable = Clue | Condition | Reason | Profile | Reflection
type RequiresRevision<T extends { revision: number }> = T
type AllEditableObjectsHaveRevision = RequiresRevision<Editable>
type WorkspaceUsesSummaries = Assert<MatterSummary[] extends Workspace['matters'] ? true : false>
type MatterUsesStrictConditions = Assert<Matter['conditions'][number] extends Condition ? true : false>
type MatterUsesStrictClues = Assert<Matter['clues'][number] extends Clue ? true : false>
type LegacyReflectionCanHaveNull = Assert<null extends OfflineReflection['version'] ? true : false>

declare const node: Omit<Clue, 'condition' | 'conditionLabel' | 'conditionOptions' | 'conditionRevision'>
const linked: Clue = { ...node, condition: 'c', conditionLabel: '时段', conditionOptions: ['课前', '课后'], conditionRevision: 2 }
// @ts-expect-error 关联条件必须同时投影标签、两个有序选项和修订号。
const missingLabel: Clue = { ...node, condition: 'c', conditionOptions: ['课前', '课后'], conditionRevision: 2 }
// @ts-expect-error 关联条件必须有两个选项。
const missingOption: Clue = { ...linked, conditionOptions: ['课前'] }
// @ts-expect-error 关联条件必须带条件修订号。
const missingRevision: Clue = { ...node, condition: 'c', conditionLabel: '时段', conditionOptions: ['课前', '课后'] }
// @ts-expect-error 未关联时不能单独提供投影。
const orphan: Clue = { ...node, conditionLabel: '时段' }

declare const reflection: Reflection
// @ts-expect-error 线上反思一定关联有效版本。
const unversionedReflection: Reflection = { ...reflection, version: null }
const concurrent: Generation = { A2: 'running', A3_1: 'running', A3_2: 'completed', A4: 'cancelled' }
// @ts-expect-error 状态来自 gen_task。
const wrongStatus: Generation = { A4: 'succeeded' }
declare const version: Omit<Version, 'evidence' | 'references'>
// @ts-expect-error 快照须保留证据及历史引用投影。
const partialVersion: Version = { ...version, evidence: [] }
const completeVersion: Version = { ...version, evidence: [], references: [] }

type StrictFacts = Assert<Matter['facts'][string] extends Condition ? true : false>
type RequiredMode = Assert<Matter extends { modelMode: 'live' | 'replay' } ? true : false>
type RequiredPending = RequiresRevision<import('../src/domain/types.ts').PendingChange>
// @ts-expect-error 并行链只允许登记过的步骤。
const unknownStep: Generation = { 'A3_3': 'running' }

const evidence: import('../src/domain/types.ts').VersionEvidence = {
  evidenceId:'e', sourceId:'s', cardStatus:'verified', quote:null, title:'材料', url:null,
  publishedAt:1_750_000_000_000, retrievedAt:null,
}
const withoutDate: typeof evidence = {...evidence, publishedAt:null}
const expires: MatterSummary = {id:'m',topic:'事项',scenario:'career',entry:'lab',draft:true,updated:1,expiresAt:2}
const savedSummary: MatterSummary = {...expires, expiresAt:null}
// @ts-expect-error 证据数组必须出现，即使为空。
const missingEvidence: Version = {...version, references:[]}
const withEvidence: Version = {...completeVersion, evidence:[evidence]}

const material: import('../src/domain/types.ts').Material = {
  id:'s',source:'来源',status:'原文可核对',supports:'',limit:'',published:1_750_000_000_000,
}
// @ts-expect-error 线上发布时间是 Unix 毫秒。
const oldMaterial: typeof material = {...material, published:'2024-01'}
const frozen: import('../src/domain/types.ts').FrozenVariable = {
  id:'v',label:'时限',kind:'number',custom:true,initial:1,rule:{routeIds:['r'],operator:'min',target:1},
}
declare const snapshotPin: import('../src/domain/types.ts').Pin
const review: import('../src/domain/types.ts').PlanReview[] | undefined = snapshotPin.review

type Patch = Extract<import('../src/index.ts').MatterEvent<Matter>, {type:'patch'}>['set']
type DefaultPatch = Extract<import('../src/index.ts').MatterEvent, {type:'patch'}>['set']
type WebPatch = Extract<import('../../../web/src/api/client.ts').MatterEvent, {type:'patch'}>['set']
const clearWeb: WebPatch = {setup:null,missingMaterial:null}
const onlyKnown: Patch = {known:{topic:'了解'}}
const allClaim: Patch = {topic:'主张',topicRevision:2,known:{topic:'主张'}}
// @ts-expect-error topic 变更必须同帧携带 known、topicRevision。
const loneTopic: Patch = {topic:'新'}
// @ts-expect-error topicRevision 同样不能单独出现。
const loneRevision: Patch = {topicRevision:2}
// @ts-expect-error 默认类型也不能发出不完整的主张改动。
const loneDefaultTopic: DefaultPatch = {topic:'新'}

import { planLabCarry, V2LabCarry } from '../src/domain/lab.ts'
declare const onlineMatter: Matter
declare const scenario: import('../src/domain/types.ts').ScenarioGuide
const draftCarry = planLabCarry(onlineMatter, scenario)
// @ts-expect-error 线上应把草稿交给写入事务分配修订号。
const invalidPublishedMatter: Matter = {...onlineMatter, conditions:draftCarry.conditions, reasons:draftCarry.reasons}
// @ts-expect-error 可变入口供离线事务使用，线上取待写入计划。
V2LabCarry(onlineMatter,scenario)

type Remote = ReturnType<typeof import('../../../web/src/api/remote.ts').createRemoteClient>
type ReadReturnsOnline = Assert<Awaited<ReturnType<Remote['read']>> extends import('../src/domain/types.ts').View ? true : false>
type WriteReturnsOnline = Assert<Awaited<ReturnType<Remote['execute']>>['state'] extends Workspace ? true : false>
type WatchesOnline = Assert<ReturnType<Remote['watch']> extends AsyncIterable<import('../src/index.ts').MatterEvent<Matter>> ? true : false>
