// @prism/shared 最小传输契约（2026-11-28）。设计索引见 docx/design/T02_契约导出索引.md。
// 第二批已补充域类型、纯规则与六份工具 Schema；传输契约保持向后兼容。

import type { CommandName } from './commands.ts'

export const CONTRACT_VERSION = '2026-12-04.v21-review.1'

// ---------------------------------------------------------------------------
// 会话与鉴权（04 §1.5）
// ---------------------------------------------------------------------------

export const SESSION_COOKIE = {
  name: 'prism_session',
  path: '/api',
  httpOnly: true,
  secure: true,
  sameSite: 'Lax',
  maxAgeDays: 30,
} as const

/** 运维接口口令：Authorization: Bearer <ADMIN_TOKEN>，常量时间比较。 */
export const ADMIN_AUTHORIZATION = {
  header: 'Authorization',
  scheme: 'Bearer',
  envVar: 'ADMIN_TOKEN',
  rateLimitPerMinute: 30,
} as const

/** 会话签名密钥的 Secret 名（04 §1.5）。 */
export const SESSION_HMAC_KEY_ENV = 'SESSION_HMAC_KEY'

// ---------------------------------------------------------------------------
// 通道（04 §1.1、§2.3）
// ---------------------------------------------------------------------------

export const API_BASE = '/api'
export const API_ROUTES = {
  session: { method: 'POST', path: '/session' },
  workspace: { method: 'GET', path: '/workspace' },
  workspaceEvents: { method: 'GET', path: '/workspace/events' },
  visitorCommands: { method: 'POST', path: '/commands' },
  matterCommands: { method: 'POST', path: '/matters/{matterId}/commands' },
  matterEvents: { method: 'GET', path: '/matters/{matterId}/events' },
  explanations: { method: 'POST', path: '/versions/{versionId}/explanations' },
  export: { method: 'GET', path: '/me/export' },
  adminMetrics: { method: 'GET', path: '/admin/metrics' },
  adminMode: { method: 'POST', path: '/admin/mode' },
} as const

export type ApiRoute = (typeof API_ROUTES)[keyof typeof API_ROUTES]

// 路由常量只含 path 参数；query 由调用方拼接（SSE 的 since、admin metrics 的 days），避免两种拼法。

/** SSE：`id:` = seq，`event:` = type，`data:` = JSON；15 秒心跳 `: ping`。 */
export const SSE_HEARTBEAT_SECONDS = 15
/** 仅事项流：连续 5 分钟无业务事件结束订阅；心跳不续命（04 §3.1）。 */
export const SSE_IDLE_TIMEOUT_SECONDS = 300
/** 事件保留：seq > seq_high − 2000 且 24 小时内；更早删除并抬高 event_floor_seq（03 §8.3）。 */
export const EVENT_RETENTION_MAX_COUNT = 2000
export const EVENT_RETENTION_HOURS = 24


// ---------------------------------------------------------------------------
// 信封（04 §1.2–1.3）
// ---------------------------------------------------------------------------

/** UUIDv7，8–64 字符。 */
export type RequestId = string

export interface CommandEnvelope<C = { type: CommandName; [key: string]: unknown }> {
  requestId: RequestId
  /** 由 requiresRevision 按命令和具体操作判断。 */
  expectedRevision?: number
  /** 访客级命令可选；对应 client.ts 的 execute(command, matterId)。 */
  matterId?: string
  command: C
}

export interface CommandData {
  /** 本命令提交后的事项 seq，前端可等 watch 追到这里再去掉“提交中”。 */
  seq?: number
  /** 被修改对象的新修订号。 */
  revision?: number
  /** start 新建的 matterId。 */
  created?: string
  /** 本命令创建的模型任务 id。 */
  taskId?: string
  /** save 成功即返回。 */
  versionId?: string
  versionNumber?: number
  /** 给用户的一句提示，程序生成，不入库。 */
  notice?: string
}

export interface ApiErrorBody<Code extends string = string> {
  code: Code
  message: string
  details?: {
    reason?: string
    currentRevision?: number
    field?: string
    retryAfterMs?: number
    callKind?: CallKind
    chainStep?: ChainStep
    upstream?: UpstreamKind
    [key: string]: unknown
  }
}

export type ApiResponse<T = CommandData> =
  | { ok: true; data: T; traceId: string }
  | { ok: false; error: ApiErrorBody<ErrorCode>; traceId: string }

// ---------------------------------------------------------------------------
// 错误码（04 §1.4）
// ---------------------------------------------------------------------------

export const ERROR_CODES = [
  'INVALID_ARGUMENT',
  'UNAUTHENTICATED',
  'FORBIDDEN',
  'NOT_FOUND',
  'REVISION_CONFLICT',
  'IDEMPOTENCY_CONFLICT',
  'RULE_VIOLATION',
  'RATE_LIMITED',
  'UPSTREAM_ERROR',
  'MODEL_OUTPUT_INVALID',
  'UPSTREAM_TIMEOUT',
  'INTERNAL_ERROR',
] as const
export type ErrorCode = (typeof ERROR_CODES)[number]

/** HTTP 状态到错误码的映射（04 §1.4；502 对应两个码）。 */
export const ERROR_HTTP_STATUS = {
  INVALID_ARGUMENT: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  REVISION_CONFLICT: 409,
  IDEMPOTENCY_CONFLICT: 409,
  RULE_VIOLATION: 422,
  RATE_LIMITED: 429,
  UPSTREAM_ERROR: 502,
  MODEL_OUTPUT_INVALID: 502,
  UPSTREAM_TIMEOUT: 504,
  INTERNAL_ERROR: 500,
} as const satisfies Record<ErrorCode, number>

/** details 的键集合（04 §1.4；值各自见对应常量）。 */
export const ERROR_DETAIL_KEYS = [
  'reason',
  'currentRevision',
  'field',
  'retryAfterMs',
  'callKind',
  'chainStep',
  'upstream',
] as const

/** openDraft 先复核可见性并查有效回执（同摘要重放、异摘要 409）；仅无有效回执且 UUIDv7 请求时间超过 24 小时才报 request_expired。重试不续期。 */
export const INVALID_ARGUMENT_DETAIL_REASONS = ['unknown_command', 'request_expired', 'use_route_command'] as const

/** 502/504 的 details.callKind。 */
export const CALL_KINDS = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6'] as const
export type CallKind = (typeof CALL_KINDS)[number]
export const CHAIN_STEPS = ['A2', 'A3_1', 'A3_2', 'A4'] as const
export type ChainStep = (typeof CHAIN_STEPS)[number]

/** 422 RULE_VIOLATION 的 details.reason。 */
export const RULE_VIOLATION_REASONS = [
  'offline_only',
  'frontend_only',
  'turn_limit',
  'turn_limit_not_reached',
  'understanding_below_threshold',
  'route_count',
  'condition_limit',
  'duplicate_condition_label',
  'condition_verified',
  'snapshot_current',
  'reference_revoked',
  'same_value',
  'undo_not_latest',
  'undo_unavailable',
  'lab_not_ready',
  'chain_running',
  'matter_saved',
  'judgment_incomplete',
  'reason_not_approved',
  'version_required',
  'already_resolved',
  'not_authorized',
  'deleting',
  'route_status',
  'pick_routes',
  'condition_status',
  'effects_pending',
] as const
export type RuleViolationReason = (typeof RULE_VIOLATION_REASONS)[number]

/** 429 RATE_LIMITED 的 details.reason。 */
export const RATE_LIMIT_REASONS = ['session_rate', 'budget_exhausted'] as const
export type RateLimitReason = (typeof RATE_LIMIT_REASONS)[number]

/** 502 UPSTREAM_ERROR 的 details.upstream。 */
export const UPSTREAM_KINDS = ['model', 'zhihu', 'web'] as const
export type UpstreamKind = (typeof UPSTREAM_KINDS)[number]

export * from './commands.ts'

/** §4.8 单次授权的独立接口，使用 CommandEnvelope<ExplainChangesCommand>。 */
export const EXPLAIN_CHANGES_COMMAND = 'explainChanges'
export interface ExplainChangesCommand {
  type: typeof EXPLAIN_CHANGES_COMMAND
  target: string
  authorized: boolean
  matterId: string | null
}

// ---------------------------------------------------------------------------
// 事件（04 §3.2、§3.3）
// ---------------------------------------------------------------------------

export const MATTER_EVENT_TYPES = ['snapshot', 'patch', 'message', 'text', 'node', 'gone', 'thinking'] as const
export type MatterEventType = (typeof MATTER_EVENT_TYPES)[number]

export const PATCH_NULLABLE_KEYS = ['setup', 'missingMaterial', 'pendingChanges', 'generation', 'geoV2'] as const
type PatchNullableKey = (typeof PATCH_NULLABLE_KEYS)[number]

// 04 §3.2 的线上补丁字段。调用方提供的域类型只决定这些字段的值与可选性。
type WirePatchField = PatchNullableKey
  | 'id' | 'topic' | 'topicRevision' | 'scenario' | 'updated' | 'seq' | 'draft' | 'known' | 'profiles' | 'modelMode'
  | 'dialogue' | 'messages' | 'allowance' | 'understanding' | 'understandingReason' | 'understandingEnough' | 'loss' | 'status' | 'labReady' | 'returnFromLab'
  | 'knownNotes' | 'clues' | 'cursor' | 'generating' | 'routes' | 'values' | 'conditions' | 'facts' | 'metrics'
  | 'reasons' | 'pins' | 'corrections' | 'audit' | 'references'
  | 'routeLedger' | 'labEntry'
  | 'boardCarry' | 'geoV2' | 'labV2' | 'pendingChanges' | 'labCandidates' | 'generation'
// 具名 DTO 无需索引签名。数组单独接收（包括 readonly），函数和迭代器不当作 DTO。
type DtoObject = object & { [Symbol.hasInstance]?: never; [Symbol.iterator]?: never }
type FieldValue = string | number | boolean | Record<string, unknown> | DtoObject | readonly unknown[]
type DefaultMatter = Partial<Record<WirePatchField, FieldValue>> & { understanding?: number; understandingReason?: string; understandingEnough?: boolean }

/** matter_state.topic_revision，从 1 起的整数；每次成功改写主张时递增。 */
type TopicRevision = { topicRevision: number }
// 默认快照接收具名 DTO 和含其他字段的对象字面量；指定域类型时保留它的字段约束。
type MatterSnapshot<M> = unknown extends M
  ? TopicRevision | (TopicRevision & Record<string, unknown>)
  : M & TopicRevision

type PatchFields<M> = {
  [K in WirePatchField & keyof M]?: NonNullable<M[K]> | (K extends PatchNullableKey
    ? ({} extends Pick<M, K> ? null : never)
    : never)
}

type ClaimField<M, K extends 'topic' | 'known'> = K extends 'topic' ? string :
  K extends keyof M ? NonNullable<M[K]> : Record<string, unknown>

export type MatterPatch<M> = Omit<PatchFields<M>, 'topic' | 'topicRevision' | 'known'> & (
  | { topic?: never; topicRevision?: never; known?: ClaimField<M, 'known'> }
  | { topic: ClaimField<M, 'topic'>; topicRevision: number; known: ClaimField<M, 'known'> }
)

/**
 * 事项流事件（SSE event.data 解码后）。
 * 字段名按 04 §3.2 固定；payload 类型在 pi-schema 完整交付后替换 unknown。
 */
export type ThinkingEvent = { type:'thinking'; message:string } & (
  | { offset:number; chunk:string }
  | { done:true; ms:number }
)

export type MatterEvent<M = unknown, Msg = unknown, C = unknown> =
  | ThinkingEvent
  | { type: 'snapshot'; seq: number; matter: MatterSnapshot<M> }
  // 04 §3.2：未发送的键保持原值，null 仅删除清单内的可选键。
  | { type: 'patch'; seq: number; set: MatterPatch<(unknown extends M ? DefaultMatter : M) & TopicRevision> }
  | { type: 'message'; seq: number; message: Msg }
  | { type: 'text'; seq: number; message: string; offset: number; chunk: string }
  | { type: 'node'; seq: number; node: C }
  | { type: 'gone'; seq: number }

export const WORKSPACE_CHANGED_KEYS = [
  'matters',
  'versions',
  'profiles',
  'reflections',
  'experiments',
] as const
export type WorkspaceChangedKey = (typeof WORKSPACE_CHANGED_KEYS)[number]

export interface WorkspaceEvent {
  type: 'workspace'
  seq: number
  changed: WorkspaceChangedKey[]
}

// ---------------------------------------------------------------------------
// 模型工具分组（04 §5）
// ---------------------------------------------------------------------------

export const MODEL_TOOL_GROUPS = {
  // ask_next 改由 ask_user 工具的 agent 循环提交（A1.chat，04 §5.2.1）；a1_understand 只留给另两种用途。
  A1: { toolName: 'a1_understand', purpose: 'start_candidates / classify_fact；ask_next 用 ask_user', streamField: 'next_question.title' },
  A2: { toolName: 'a2_material_check', purpose: '材料与主张关系核对' },
  A3: { toolName: 'a3_strata_nodes', purpose: '剖面节点（两批）', streamField: 'nodes[]' },
  A4: { toolName: 'a4_blind_review', purpose: '盲点审查' },
  A5: { toolName: 'a5_explain', purpose: '情景解释 + 助手问答', streamField: 'text' },
  A6: { toolName: 'a6_change_explain', purpose: '变化解释（只返回不入库）' },
} as const satisfies Record<CallKind, { toolName: string; purpose: string; streamField?: string }>

export type ModelToolGroup = CallKind

/** 每次调用的预算（attempts / 时间预算 / 用完后，04 §1.7）。 */
export const MODEL_CALL_BUDGET = {
  // ask_next 不再插入模板问题：显示“这一轮没想好”与重试入口（C5）。单次 agent 循环 40 秒。
  A1: { maxAttempts: 2, timeoutSeconds: 40, fallback: 'retry_entry' },
  // 关系标“无法判断”，is_missing_material 视情况置 1。
  A2: { maxAttempts: 2, timeoutSeconds: 60, perBatch: true, fallback: 'unknown_relation' },
  // 保留表层与“待补充”节点，显示重试。
  A3: { maxAttempts: 2, timeoutSeconds: 60, perBatch: true, fallback: 'keep_partial_nodes' },
  // 盲点层不显示，提示重试。
  A4: { maxAttempts: 2, timeoutSeconds: 45, fallback: 'hide_blind_layer' },
  // 程序模板，explanation_status=fallback。
  A5: { maxAttempts: 2, timeoutSeconds: 15, fallback: 'template_explanation' },
  // 只显示程序对照，提示“AI 解释暂不可用”。
  A6: { maxAttempts: 2, timeoutSeconds: 20, fallback: 'program_comparison' },
} as const satisfies Record<ModelToolGroup, {
  maxAttempts: number
  timeoutSeconds: number
  fallback: string
  perBatch?: boolean
}>

/** 严格工具 schema 的硬约束（DeepSeek Beta strict，04 §5.1）。 */
export const STRICT_TOOL_CONSTRAINTS = {
  allPropertiesRequired: true,
  additionalProperties: false,
  /** `pattern` 可用；`format` 只允许下列值。 */
  allowedFormats: ['email', 'hostname', 'ipv4', 'ipv6', 'uuid'],
  forbiddenKeywords: ['$ref', '$defs', 'oneOf', 'allOf', 'minLength', 'maxLength', 'minItems', 'maxItems'],
  forbiddenTypes: ['null'],
} as const

// ---------------------------------------------------------------------------
// 演示模式（04 §2.3）
// ---------------------------------------------------------------------------

// 业务模式；环境变量 MODEL_MODE 的 fake 值仅供本地测试。
export const MODEL_MODES = ['live', 'replay'] as const
export type ModelMode = (typeof MODEL_MODES)[number]

/** 管理接口返回的顶层字段（04 §2.3）；已结算、预留、可用三项来自 MetricsDO 权威账本。 */
export const ADMIN_METRICS_KEYS = [
  'mode',
  'dayBudgetCny',
  'daySpentCny',
  'dayReservedCny',
  'dayAvailableCny',
  'quota',
  'estimatedDoGbSeconds',
  'groups',
] as const

/** 本人数据导出（04 §2.2）。 */
export const EXPORT_FORMAT = {
  format: 'PrismAgent.export',
  schemaVersion: 1,
} as const
export const EXPORT_TOP_LEVEL_KEYS = [
  'format',
  'schemaVersion',
  'exportedAt',
  'userId',
  'profiles',
  'profileRevisions',
  'matters',
  'versions',
  'reflections',
  'experiments',
] as const

// ---------------------------------------------------------------------------
// 第二批：域类型、工具 Schema、请求校验与文本工具
// ---------------------------------------------------------------------------
export * from './domain/types.ts'
export * from './domain/id.ts'
export * from './schemas/tools.ts'
export * from './validation.ts'
export * from './text.ts'
export * from './model-settings.ts'
