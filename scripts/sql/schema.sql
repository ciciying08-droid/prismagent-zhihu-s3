-- PrismAgent 建表脚本（迁移 0001_init）
-- 05b 评审修改（2026-11-26）：事项首次成功写命令与续期依据同事务更新。
-- 05 评审修改（2026-11-26）：保存状态通知复用作业表，事项侧保存已应用的状态与工作区序号。
-- 05 评审修改（2026-11-26）：三张版本依据关联表按各自复合主键存储（WITHOUT ROWID）。
-- 05 评审修改（2026-11-26）：保存新事项选定的真实或回放模式。
-- 05 评审修改（2026-11-26）：草稿主动打开及成功操作续期，鉴权和后台访问只读。
-- 05 评审修改（2026-11-26）：全删标记与每访客恢复界限共同约束 PITR。
-- 与 docx/design/03.数据库设计.md 一一对应；字段、约束、索引如有改动，两处同步修改。
-- 只用于评审与后续迁移，本任务不执行。
--
-- 约定（DB-01–DB-03、DB-10、DB-11）：
--   * 表、列、索引用英文小写 snake_case；主键为服务端生成的 UUIDv7 小写文本（另有说明的除外）。
--   * 时间为 UTC Unix 毫秒整数，列名以 _at 结尾；未知时留空。
--   * 布尔列以 is_ 开头，取 0 / 1。
--   * JSON 列以 _json 结尾，只放有版本、有界的快照、载荷或整体读写的配置。
--   * 每张表上方的 @store 注明逻辑存储：
--       global  —— 全局（不含用户正文）；
--       visitor —— 访客级（Durable Object 方案中为每个访客一个 VisitorDO）；
--       matter  —— 事项级（Durable Object 方案中为每个事项一个 MatterDO）；
--       both    —— 访客级与事项级各建一份，DDL 相同。
--     单库方案（DB-05）把全部表建在同一个 SQLite 文件里，逻辑存储之间同样不建物理外键，
--     由程序校验归属与存在性（DB-11 跨存储关联）。两种方案因此共用本文件。
--   * 每个连接在写事务前执行 PRAGMA foreign_keys = ON 并核验（DB-12）。

PRAGMA foreign_keys = ON;

-- =====================================================================
-- 0. 迁移记录（每个存储各一份，DB-19）
-- =====================================================================

-- @store both, global
CREATE TABLE schema_migration (
  version       INTEGER PRIMARY KEY,           -- 顺序编号，发布后不改写
  name          TEXT    NOT NULL,
  applied_at    INTEGER NOT NULL
) STRICT;

-- =====================================================================
-- 1. 全局（不含用户正文）
-- =====================================================================

-- @store global
-- 「删除我的全部数据」后留下的无内容记录：拒绝旧会话和该访客备份恢复。单项清理的恢复界限由 MetricsDO 同步 KV 维护（DB-16）。
CREATE TABLE deleted_visitor (
  user_id       TEXT    PRIMARY KEY,
  deleted_at    INTEGER NOT NULL
) STRICT;

-- @store global
-- 每次模型调用一行，只记数字和编号（DB-22、ENG-10）。不随事项删除，不含任何正文。
CREATE TABLE turn_metric (
  metric_id           TEXT    PRIMARY KEY,
  matter_id           TEXT,                    -- 无内容编号
  request_id          TEXT,                    -- 触发本轮的 requestId
  task_id             TEXT,
  run_id              TEXT,
  turn_index          INTEGER,                 -- 事项内第几轮问答；非问答为空
  call_kind           TEXT    NOT NULL CHECK (call_kind IN ('A1','A2','A3','A4','A5','A6')),
  chain_step          TEXT    CHECK (chain_step IN ('A2','A3_1','A3_2','A4')),
  model_name          TEXT,
  prompt_version      TEXT,
  material_ids_json   TEXT,                    -- 本次传入的材料编号数组，只有编号
  first_visible_ms    INTEGER CHECK (first_visible_ms >= 0),
  total_ms            INTEGER CHECK (total_ms >= 0),
  input_tokens        INTEGER CHECK (input_tokens >= 0),
  cached_input_tokens INTEGER CHECK (cached_input_tokens >= 0),
  output_tokens       INTEGER CHECK (output_tokens >= 0),
  cost_micro_cny      INTEGER CHECK (cost_micro_cny >= 0),   -- 百万分之一元
  error_code          TEXT,                    -- 分类错误码，如 UPSTREAM_TIMEOUT
  created_at          INTEGER NOT NULL
) STRICT;
CREATE INDEX idx_turn_metric_created ON turn_metric (created_at);
CREATE INDEX idx_turn_metric_kind ON turn_metric (call_kind, created_at);

-- =====================================================================
-- 2. 访客级
-- =====================================================================

-- @store visitor
CREATE TABLE visitor (
  user_id       TEXT    PRIMARY KEY,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL,
  deleting_at   INTEGER                       -- 「删除我的全部数据」进行中：拒绝一切新写入（DB-06）
) STRICT;

-- @store visitor
-- 事项目录：时间机器的已保存 / 未保存两栏、7 天清理。事项的工作状态在 matter_state。
CREATE TABLE matter (
  matter_id     TEXT    PRIMARY KEY,
  user_id       TEXT    NOT NULL REFERENCES visitor (user_id) ON DELETE RESTRICT,
  title         TEXT    NOT NULL CHECK (length(title) BETWEEN 1 AND 500),  -- matter_state.topic 的镜像
  scenario      TEXT    NOT NULL CHECK (scenario IN ('research','career')),
  entry         TEXT    NOT NULL CHECK (entry IN ('explore','lab')),        -- 从哪个入口开始
  is_saved      INTEGER NOT NULL DEFAULT 0 CHECK (is_saved IN (0,1)),      -- 有至少一个未删除的判断版本
  expires_at    INTEGER,                                                  -- 未保存时必填：最近主动打开或成功操作 + 7 天
  deleted_at    INTEGER,                                                  -- 删除进行中，立即撤下可见性（DB-13）
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  CHECK ((is_saved = 1 AND expires_at IS NULL) OR (is_saved = 0 AND expires_at IS NOT NULL))
) STRICT;
CREATE INDEX idx_matter_user_list ON matter (user_id, is_saved, updated_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX idx_matter_expiry ON matter (expires_at) WHERE is_saved = 0 AND deleted_at IS NULL;

-- @store visitor
-- 长期档案（V18①：10 类，跨事项复用）。
CREATE TABLE profile (
  profile_id         TEXT    PRIMARY KEY,
  user_id            TEXT    NOT NULL REFERENCES visitor (user_id) ON DELETE RESTRICT,
  category           TEXT    NOT NULL CHECK (category IN ('background','education','career','skills','goals',
                                                          'interests','values','risk','constraints','memory')),
  slot               TEXT    CHECK (slot IN ('topic','routes','lean','reason','limit','deadline','experience')),
  text               TEXT    NOT NULL CHECK (length(text) BETWEEN 1 AND 2000),
  source_matter_id   TEXT,                    -- 由对话存入时记录；手动新增为空（DB-18）
  source_message_id  TEXT,
  revision           INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
) STRICT;
CREATE INDEX idx_profile_user ON profile (user_id, category, updated_at DESC);

-- @store visitor
-- 档案修订：第 1 版即创建时的内容。删除档案时随之彻底删除（§8.4.6）。
CREATE TABLE profile_revision (
  profile_id         TEXT    NOT NULL REFERENCES profile (profile_id) ON DELETE CASCADE,
  revision_number    INTEGER NOT NULL CHECK (revision_number >= 1),
  category           TEXT    NOT NULL,
  slot               TEXT,
  text               TEXT    NOT NULL,
  source_matter_id   TEXT,
  source_message_id  TEXT,
  revised_at         INTEGER NOT NULL,
  PRIMARY KEY (profile_id, revision_number)
) STRICT;

-- @store visitor
-- 正式判断：每个事项至多一条；当前版本 = 未删除的最大 version_number（计算，不另存指针）。
CREATE TABLE judgment_record (
  judgment_id        TEXT    PRIMARY KEY,
  user_id            TEXT    NOT NULL REFERENCES visitor (user_id) ON DELETE RESTRICT,
  matter_id          TEXT    NOT NULL UNIQUE REFERENCES matter (matter_id) ON DELETE RESTRICT,
  title              TEXT    NOT NULL,
  last_version_number INTEGER NOT NULL DEFAULT 0 CHECK (last_version_number >= 0),  -- 已分配的最大序号，不复用
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
) STRICT;

-- @store visitor
-- 判断版本：不可变快照（DB-09）。快照内容见 03 §4.3 judgment_version.snapshot_json。
CREATE TABLE judgment_version (
  version_id              TEXT    PRIMARY KEY,
  judgment_id             TEXT    NOT NULL REFERENCES judgment_record (judgment_id) ON DELETE RESTRICT,
  user_id                 TEXT    NOT NULL REFERENCES visitor (user_id) ON DELETE RESTRICT,
  matter_id               TEXT    NOT NULL REFERENCES matter (matter_id) ON DELETE RESTRICT,
  version_number          INTEGER NOT NULL CHECK (version_number >= 1),
  title                   TEXT    NOT NULL,                     -- 保存时的事项主题
  stance_text             TEXT    NOT NULL CHECK (length(stance_text) BETWEEN 1 AND 2000),
  confidence_level        TEXT    CHECK (confidence_level IN ('high','medium','low')),
  next_step_text          TEXT,                                 -- 用户确认的下一步，交给母项目 B
  next_step_confirmed_at  INTEGER,                              -- 有下一步时 = saved_at
  snapshot_schema_version INTEGER NOT NULL,
  snapshot_json           TEXT    NOT NULL,
  saved_at                INTEGER NOT NULL,
  UNIQUE (judgment_id, version_number),
  CHECK ((next_step_text IS NULL) = (next_step_confirmed_at IS NULL))
) STRICT;
CREATE INDEX idx_version_user_time ON judgment_version (user_id, saved_at DESC);
CREATE INDEX idx_version_matter ON judgment_version (matter_id, version_number DESC);

-- @store visitor
-- 版本保存时实际使用的依据（§8.4 judgment_version_*）。目标在事项级存储，按编号保存，不建外键。
CREATE TABLE version_node (
  version_id    TEXT NOT NULL REFERENCES judgment_version (version_id) ON DELETE CASCADE,
  node_id       TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('reason','claim','trial','reference')),
  PRIMARY KEY (version_id, node_id)
) STRICT, WITHOUT ROWID;

-- @store visitor
CREATE TABLE version_evidence (
  version_id    TEXT NOT NULL REFERENCES judgment_version (version_id) ON DELETE CASCADE,
  evidence_id   TEXT NOT NULL,
  source_id     TEXT NOT NULL,
  PRIMARY KEY (version_id, evidence_id)
) STRICT, WITHOUT ROWID;

-- @store visitor
CREATE TABLE version_scenario (
  version_id    TEXT NOT NULL REFERENCES judgment_version (version_id) ON DELETE CASCADE,
  snapshot_id   TEXT NOT NULL,
  PRIMARY KEY (version_id, snapshot_id)
) STRICT, WITHOUT ROWID;

-- @store visitor
-- 个人反思：必须关联本人同一事项的一个判断版本；删除版本时一并删除（03 §7）。
CREATE TABLE reflection (
  reflection_id TEXT    PRIMARY KEY,
  user_id       TEXT    NOT NULL REFERENCES visitor (user_id) ON DELETE RESTRICT,
  matter_id     TEXT    NOT NULL,             -- 冗余便于按事项查找；与版本的 matter_id 一致由程序校验
  version_id    TEXT    NOT NULL REFERENCES judgment_version (version_id) ON DELETE CASCADE,
  topic         TEXT    NOT NULL,
  text          TEXT    NOT NULL CHECK (length(text) BETWEEN 1 AND 5000),
  revision      INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
) STRICT;
CREATE INDEX idx_reflection_user ON reflection (user_id, updated_at DESC);
CREATE INDEX idx_reflection_version ON reflection (version_id);

-- @store visitor
-- 实验情景存档：自包含快照，独立于事项保留（事项清理后仍在）；只由移出或删除全部数据删除。
CREATE TABLE experiment_archive (
  archive_id               TEXT    PRIMARY KEY,
  user_id                  TEXT    NOT NULL REFERENCES visitor (user_id) ON DELETE RESTRICT,
  matter_id                TEXT    NOT NULL,          -- 只记编号，不建外键
  source_snapshot_id       TEXT    NOT NULL,          -- 存档时的 scenario_snapshot
  name                     TEXT    NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  topic                    TEXT    NOT NULL,
  snapshot_schema_version  INTEGER NOT NULL,
  scenario_snapshot_json   TEXT    NOT NULL,          -- 含变量取值、各路结果与 A5 解释
  profile_snapshots_json   TEXT    NOT NULL,          -- 存档时引用的档案快照
  known_conditions_json    TEXT    NOT NULL,          -- 存档时的了解清单与已核实条件
  archived_at              INTEGER NOT NULL
) STRICT;
CREATE INDEX idx_archive_user ON experiment_archive (user_id, archived_at DESC);

-- @store visitor
-- 引用与单次解释的授权（§8.3.5 Authorization Record）。只含编号与范围，不含正文。
CREATE TABLE authorization_record (
  authorization_id   TEXT    PRIMARY KEY,
  user_id            TEXT    NOT NULL REFERENCES visitor (user_id) ON DELETE RESTRICT,
  purpose            TEXT    NOT NULL CHECK (purpose IN ('exploration_context','judgment_comparison')),
  judgment_id        TEXT    NOT NULL,
  version_id         TEXT    NOT NULL,
  matter_id          TEXT,                    -- 引用到哪个事项（exploration_context 必填）
  target_kind        TEXT    CHECK (target_kind IN ('version','matter')),   -- 解释时对照的另一方
  target_id          TEXT,
  scope_json         TEXT    NOT NULL,        -- 例 {"reasons":true,"conditions":true}
  status             TEXT    NOT NULL CHECK (status IN ('authorized','revoked','consumed','expired')),
  authorized_at      INTEGER NOT NULL,
  revoked_at         INTEGER,
  created_at         INTEGER NOT NULL,
  CHECK (purpose <> 'exploration_context' OR matter_id IS NOT NULL),
  CHECK (purpose <> 'judgment_comparison' OR (target_kind IS NOT NULL AND target_id IS NOT NULL))
) STRICT;
CREATE INDEX idx_auth_version ON authorization_record (version_id, status);
CREATE INDEX idx_auth_matter ON authorization_record (matter_id, status);

-- =====================================================================
-- 3. 事项级
-- =====================================================================

-- @store matter
-- 事项的工作状态，每个事项一行；其余事项级表都以它为父表。
CREATE TABLE matter_state (
  matter_id            TEXT    PRIMARY KEY,   -- 与访客级 matter 同号（跨存储，不建外键）
  user_id              TEXT    NOT NULL,
  topic                TEXT    NOT NULL CHECK (length(topic) BETWEEN 1 AND 500),
  original_topic       TEXT    NOT NULL,      -- start 时的原话，editClaim 不覆盖
  topic_revision       INTEGER NOT NULL DEFAULT 1 CHECK (topic_revision >= 1),
  scenario             TEXT    NOT NULL CHECK (scenario IN ('research','career')),
  is_saved             INTEGER NOT NULL DEFAULT 0 CHECK (is_saved IN (0,1)),  -- 事项订阅副本，权威值在访客目录
  model_mode           TEXT    NOT NULL DEFAULT 'live' CHECK (model_mode IN ('live','replay')), -- 05 决定 7
  last_user_commit_at  INTEGER,               -- UTC 毫秒；尚无事项侧首次用户提交或旧库升级时为空
  save_state_seq       INTEGER NOT NULL DEFAULT 0 CHECK (save_state_seq >= 0), -- 已应用保存状态的工作区序号
  seq_high             INTEGER NOT NULL DEFAULT 0 CHECK (seq_high >= 0),    -- 已分配的最大 seq（DB-08）
  event_floor_seq      INTEGER NOT NULL DEFAULT 0 CHECK (event_floor_seq >= 0), -- 小于它的事件已清除，需发快照
  turn_allowance       INTEGER NOT NULL DEFAULT 20 CHECK (turn_allowance >= 0), -- 问答上限，继续时加 20
  understanding_adjust INTEGER NOT NULL DEFAULT 0 CHECK (understanding_adjust BETWEEN -10 AND 10),
  adjust_reason        TEXT,                  -- A1 微调的理由
  loss_note            TEXT,                  -- 了解程度下降的原因
  status_text          TEXT,                  -- 实时状态行（W3），程序生成
  is_missing_material  INTEGER NOT NULL DEFAULT 0 CHECK (is_missing_material IN (0,1)),
  lab_ready            INTEGER NOT NULL DEFAULT 0 CHECK (lab_ready IN (0,1)),
  lab_setup_json       TEXT,                  -- 直达岔路「开始比较」前的草稿（整体读写）
  is_return_from_lab   INTEGER NOT NULL DEFAULT 0 CHECK (is_return_from_lab IN (0,1)),
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
) STRICT;

-- @store matter
-- 事项消息（含原始输入）。用户消息即原始输入，不另存一份（03 §1 决定 1）。
CREATE TABLE message (
  message_id          TEXT    PRIMARY KEY,
  matter_id           TEXT    NOT NULL REFERENCES matter_state (matter_id) ON DELETE RESTRICT,
  role                TEXT    NOT NULL CHECK (role IN ('ai','user')),
  kind                TEXT    NOT NULL CHECK (kind IN ('intro','question','limit','complete','note','answer','skip','explain')),
  text                TEXT    NOT NULL DEFAULT '' CHECK (length(text) <= 20000),
  is_done             INTEGER NOT NULL DEFAULT 1 CHECK (is_done IN (0,1)),
  via                 TEXT    CHECK (via IN ('assistant')),            -- 来自勘探助手（V2）
  place               TEXT    NOT NULL DEFAULT 'chat' CHECK (place IN ('chat','board','lab')),
  assist_mode         TEXT    CHECK (assist_mode IN ('fact','add','ask')),
  action              TEXT    CHECK (action IN ('history')),           -- 引导打开时间机器
  slot                TEXT    CHECK (slot IN ('topic','routes','lean','reason','limit','deadline','experience')),
  why                 TEXT,                                            -- 问题附带的“为什么问”
  options_json        TEXT,                                            -- {"multi":bool,"items":[{"text","alone"}]}
  input_type          TEXT    CHECK (input_type IN ('opinion','question','judgment','supplement')),
  reply_to_message_id TEXT    REFERENCES message (message_id) ON DELETE RESTRICT,  -- 回答对应的问题
  task_id             TEXT    REFERENCES gen_task (task_id) ON DELETE RESTRICT,     -- 生成它的任务
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  CHECK (role = 'ai' OR is_done = 1),
  CHECK (input_type IS NULL OR role = 'user')
) STRICT;
CREATE INDEX idx_message_matter ON message (matter_id, created_at);

-- @store matter
-- 了解清单：每个事项每个 slot 一行（Q4）。权重由程序按场景配置，不存储。
CREATE TABLE checklist_item (
  matter_id          TEXT    NOT NULL REFERENCES matter_state (matter_id) ON DELETE RESTRICT,
  slot               TEXT    NOT NULL CHECK (slot IN ('topic','routes','lean','reason','limit','deadline','experience')),
  value_text         TEXT,
  status             TEXT    NOT NULL CHECK (status IN ('confirmed','retracted')),
  origin             TEXT    NOT NULL CHECK (origin IN ('answer','profile','lab','claim_edit','start')),
  source_message_id  TEXT    REFERENCES message (message_id) ON DELETE RESTRICT,
  profile_id         TEXT,                    -- origin = profile 时，对应 profile_snapshot
  updated_at         INTEGER NOT NULL,
  PRIMARY KEY (matter_id, slot),
  CHECK (status = 'retracted' OR value_text IS NOT NULL)
) STRICT;

-- @store matter
-- 事项引用的档案快照：开始事项时按用户确认写入，不随档案原件改动（V18①）。
CREATE TABLE profile_snapshot (
  matter_id                TEXT    NOT NULL REFERENCES matter_state (matter_id) ON DELETE RESTRICT,
  profile_id               TEXT    NOT NULL,  -- 原件可能已删除，不建外键
  profile_revision_number  INTEGER NOT NULL,
  category                 TEXT    NOT NULL,
  slot                     TEXT,
  text                     TEXT    NOT NULL,
  source_matter_id         TEXT,
  source_message_id        TEXT,
  selected_at              INTEGER NOT NULL,
  PRIMARY KEY (matter_id, profile_id)
) STRICT;

-- @store matter
-- 认知剖面节点：五层统一一张表（03 §1 决定 2）。
CREATE TABLE strata_node (
  node_id             TEXT    PRIMARY KEY,
  matter_id           TEXT    NOT NULL REFERENCES matter_state (matter_id) ON DELETE RESTRICT,
  layer               TEXT    CHECK (layer IN ('claim','evidence','assumption','blindspot','variable')), -- 可以试做为空
  kind                TEXT    CHECK (kind IN ('route','cause','blind','trial')),  -- 可选方向/可能原因/可能没想到/可以试做
  depth               TEXT    NOT NULL CHECK (depth IN ('surface','middle','deep')),
  origin              TEXT    NOT NULL CHECK (origin IN ('user','ai','reference','pending')),
  said                TEXT    CHECK (said IN ('reason','route','limit')),          -- 用户原话的细分
  is_lean             INTEGER NOT NULL DEFAULT 0 CHECK (is_lean IN (0,1)),
  text                TEXT    NOT NULL CHECK (length(text) BETWEEN 1 AND 2000),
  original_text       TEXT,                   -- 用户改写前的文字；未改写为空
  quote               TEXT    NOT NULL DEFAULT '',  -- 为什么提出：引用的用户原话
  how_to_verify       TEXT,
  status              TEXT    NOT NULL CHECK (status IN ('candidate','accepted','edited','irrelevant')),
  is_picked           INTEGER NOT NULL DEFAULT 0 CHECK (is_picked IN (0,1)),
  is_explicit         INTEGER NOT NULL DEFAULT 0 CHECK (is_explicit IN (0,1)),  -- 用户点过「认可」
  condition_id        TEXT    REFERENCES lab_condition (condition_id) ON DELETE SET NULL,  -- 取决于哪个条件（V1）
  reference_id        TEXT    REFERENCES history_reference (reference_id) ON DELETE RESTRICT,
  missing_slot        TEXT    CHECK (missing_slot IN ('topic','routes','lean','reason','limit','deadline','experience')),
  visibility          TEXT    NOT NULL DEFAULT 'visible' CHECK (visibility IN ('visible','pending_review','dropped')),
  review_verdict      TEXT    CHECK (review_verdict IN ('keep','drop')),   -- A4 审查结论（V19①）
  review_basis        TEXT,
  review_impact       TEXT,
  review_uncertainty  TEXT,
  drop_reason         TEXT,
  review_task_id      TEXT    REFERENCES gen_task (task_id) ON DELETE RESTRICT,
  reviewed_at         INTEGER,
  origin_task_id      TEXT    REFERENCES gen_task (task_id) ON DELETE RESTRICT,
  ordinal             INTEGER CHECK (ordinal >= 0),                      -- 该任务输出中的序号
  source_message_id   TEXT    REFERENCES message (message_id) ON DELETE RESTRICT,
  revision            INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  UNIQUE (origin_task_id, ordinal),                                      -- 重跑只补缺（API-13）
  CHECK (origin <> 'pending' OR missing_slot IS NOT NULL),
  CHECK (origin <> 'reference' OR reference_id IS NOT NULL),
  CHECK (visibility <> 'dropped' OR (review_verdict IS 'drop' AND drop_reason IS NOT NULL)),
  CHECK (status <> 'edited' OR original_text IS NOT NULL OR origin = 'reference' OR condition_id IS NOT NULL)
) STRICT;
CREATE INDEX idx_node_layer ON strata_node (matter_id, layer, status) WHERE visibility = 'visible';
CREATE INDEX idx_node_picked ON strata_node (matter_id) WHERE is_picked = 1;
CREATE INDEX idx_node_condition ON strata_node (condition_id) WHERE condition_id IS NOT NULL;

-- @store matter
-- 节点之间的关联：与哪条理由相关、审查依据、试做项对应的条目。
CREATE TABLE node_basis (
  node_id         TEXT NOT NULL REFERENCES strata_node (node_id) ON DELETE CASCADE,
  target_node_id  TEXT NOT NULL REFERENCES strata_node (node_id) ON DELETE CASCADE,
  role            TEXT NOT NULL CHECK (role IN ('reason','basis','trial_for')),
  PRIMARY KEY (node_id, target_node_id, role)
) STRICT;
CREATE INDEX idx_basis_target ON node_basis (target_node_id);

-- @store matter
-- 材料来源（网页、知乎回答、用户粘贴）。不保存网页正文，只保存元数据（§8.8 最小化）。
CREATE TABLE material_source (
  source_id      TEXT    PRIMARY KEY,
  matter_id      TEXT    NOT NULL REFERENCES matter_state (matter_id) ON DELETE RESTRICT,
  platform       TEXT    NOT NULL CHECK (platform IN ('zhihu','web','user')),
  url            TEXT    CHECK (url IS NULL OR url LIKE 'http%'),
  title          TEXT,
  author         TEXT,
  published_at   INTEGER,                     -- 未知留空，不用采集时间代替（DB-03）
  retrieved_at   INTEGER,                     -- 实际检索或读页时间；用户粘贴的文字为空
  fetch_status   TEXT    NOT NULL CHECK (fetch_status IN ('not_fetched','available','unavailable','parse_failed')),
  is_sample      INTEGER NOT NULL DEFAULT 0 CHECK (is_sample IN (0,1)),   -- 演示数据
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
) STRICT;

-- @store matter
-- 材料卡（证据片段）：引句逐字取自原文页面或 ContentText（V17）。
CREATE TABLE evidence (
  evidence_id     TEXT    PRIMARY KEY,
  matter_id       TEXT    NOT NULL REFERENCES matter_state (matter_id) ON DELETE RESTRICT,
  source_id       TEXT    NOT NULL REFERENCES material_source (source_id) ON DELETE RESTRICT,
  card_status     TEXT    NOT NULL CHECK (card_status IN ('verified','summary_only','link_only','user_reported')),
  quote_text      TEXT,                       -- 逐字引用；程序核对后才写入
  quote_location  TEXT,                       -- 章节、段落或 ContentText
  quote_note      TEXT,                       -- 如“摘自知乎搜索摘要”
  user_text       TEXT,                       -- 用户粘贴的原文（user_reported）
  source_message_id TEXT  REFERENCES message (message_id) ON DELETE RESTRICT,
  is_sample       INTEGER NOT NULL DEFAULT 0 CHECK (is_sample IN (0,1)),
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  CHECK (card_status <> 'verified' OR quote_text IS NOT NULL),
  CHECK (card_status <> 'user_reported' OR user_text IS NOT NULL OR quote_text IS NOT NULL)
) STRICT;
CREATE INDEX idx_evidence_source ON evidence (source_id);

-- @store matter
-- 材料与主张（原始主张层节点）的关系，A2 输出（§8.3.3 Evidence Relation）。
CREATE TABLE evidence_relation (
  relation_id             TEXT    PRIMARY KEY,
  matter_id               TEXT    NOT NULL REFERENCES matter_state (matter_id) ON DELETE RESTRICT,
  evidence_id             TEXT    NOT NULL REFERENCES evidence (evidence_id) ON DELETE CASCADE,
  claim_node_id           TEXT    NOT NULL REFERENCES strata_node (node_id) ON DELETE CASCADE,
  relation                TEXT    NOT NULL CHECK (relation IN ('supports','limits','contradicts','undetermined')),
  supports_text           TEXT    NOT NULL DEFAULT '',
  does_not_support_text   TEXT    NOT NULL DEFAULT '',
  missing_conditions_json TEXT    NOT NULL DEFAULT '[]',
  object_scope            TEXT,
  review_status           TEXT    NOT NULL CHECK (review_status IN ('valid','invalid','needs_review')),
  task_id                 TEXT    REFERENCES gen_task (task_id) ON DELETE RESTRICT,
  created_at              INTEGER NOT NULL,
  UNIQUE (evidence_id, claim_node_id)
) STRICT;
CREATE INDEX idx_relation_claim ON evidence_relation (claim_node_id);

-- @store matter
CREATE TABLE node_material (
  node_id      TEXT NOT NULL REFERENCES strata_node (node_id) ON DELETE CASCADE,
  evidence_id  TEXT NOT NULL REFERENCES evidence (evidence_id) ON DELETE CASCADE,
  PRIMARY KEY (node_id, evidence_id)
) STRICT;
CREATE INDEX idx_node_material_evidence ON node_material (evidence_id);

-- @store matter
-- 剖面进度（V18-08）：每个事项一行。
CREATE TABLE strata_progress (
  matter_id     TEXT    PRIMARY KEY REFERENCES matter_state (matter_id) ON DELETE RESTRICT,
  is_started    INTEGER NOT NULL DEFAULT 0 CHECK (is_started IN (0,1)),
  active_layer  INTEGER CHECK (active_layer BETWEEN 0 AND 4),
  updated_at    INTEGER NOT NULL
) STRICT;

-- @store matter
CREATE TABLE strata_layer_visit (
  matter_id     TEXT    NOT NULL REFERENCES matter_state (matter_id) ON DELETE RESTRICT,
  layer_index   INTEGER NOT NULL CHECK (layer_index BETWEEN 0 AND 4),
  explored_at   INTEGER NOT NULL,
  PRIMARY KEY (matter_id, layer_index)
) STRICT;

-- @store matter
-- 剖面标注：target_key 为 “层序号:layer” 或 “层序号:节点 id”。设置型命令，后到者生效。
CREATE TABLE strata_annotation (
  matter_id     TEXT    NOT NULL REFERENCES matter_state (matter_id) ON DELETE RESTRICT,
  target_key    TEXT    NOT NULL CHECK (length(target_key) <= 100),
  status        TEXT    CHECK (status IN ('accepted','questioned','to_verify')),
  notes_json    TEXT    NOT NULL DEFAULT '[]', -- 用户补充文字数组，整体覆盖，最多 20 条
  impact        INTEGER NOT NULL DEFAULT 0 CHECK (impact BETWEEN 0 AND 3),
  control       INTEGER NOT NULL DEFAULT 0 CHECK (control BETWEEN 0 AND 3),
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (matter_id, target_key)
) STRICT;

-- @store matter
-- 岔路的路（2–3 条，程序校验）。node_id 为空表示直达岔路时用户填的路。
CREATE TABLE lab_route (
  route_id      TEXT    PRIMARY KEY,
  matter_id     TEXT    NOT NULL REFERENCES matter_state (matter_id) ON DELETE RESTRICT,
  text          TEXT    NOT NULL CHECK (length(text) BETWEEN 1 AND 500),
  hint          TEXT,
  node_id       TEXT    REFERENCES strata_node (node_id) ON DELETE SET NULL,
  origin        TEXT    NOT NULL CHECK (origin IN ('board','direct','candidate')),
  is_carried    INTEGER NOT NULL DEFAULT 0 CHECK (is_carried IN (0,1)),  -- 最近一次 labCarry 从剖面带入
  sort_order    INTEGER NOT NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
) STRICT;
CREATE INDEX idx_route_matter ON lab_route (matter_id, sort_order);

-- @store matter
-- 两值条件：事项内全部已知条件（in_lab = 1 的进入当前比较，最多 8 个）。
CREATE TABLE lab_condition (
  condition_id    TEXT    PRIMARY KEY,
  matter_id       TEXT    NOT NULL REFERENCES matter_state (matter_id) ON DELETE RESTRICT,
  label           TEXT    NOT NULL CHECK (length(label) BETWEEN 1 AND 200),
  value_a         TEXT    NOT NULL,           -- 取值 0 的文字
  value_b         TEXT    NOT NULL,           -- 取值 1 的文字
  verified_value  INTEGER CHECK (verified_value IN (0,1)),   -- 已核实的事实；空 = 未核实
  current_value   INTEGER CHECK (current_value IN (0,1)),    -- 本轮假设值，不回写事实
  baseline_value  INTEGER CHECK (baseline_value IN (0,1)),   -- 「恢复初始」用
  in_lab          INTEGER NOT NULL DEFAULT 0 CHECK (in_lab IN (0,1)),
  is_carried      INTEGER NOT NULL DEFAULT 0 CHECK (is_carried IN (0,1)),  -- 最近一次 labCarry 从剖面带入
  node_id         TEXT    REFERENCES strata_node (node_id) ON DELETE SET NULL,
  reference_id    TEXT    REFERENCES history_reference (reference_id) ON DELETE RESTRICT,
  origin          TEXT    NOT NULL CHECK (origin IN ('ai','user','direct','reference','candidate')),
  sort_order      INTEGER NOT NULL,
  revision        INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  CHECK (origin <> 'reference' OR reference_id IS NOT NULL)
) STRICT;
CREATE INDEX idx_condition_lab ON lab_condition (matter_id, in_lab, sort_order);
CREATE UNIQUE INDEX uq_condition_label ON lab_condition (matter_id, label) WHERE in_lab = 1;

-- @store matter
-- 理由（V1）：用户说过的理由或勾选进岔路的节点，挂在路上。
CREATE TABLE lab_reason (
  reason_id     TEXT    PRIMARY KEY,
  matter_id     TEXT    NOT NULL REFERENCES matter_state (matter_id) ON DELETE RESTRICT,
  route_id      TEXT    NOT NULL REFERENCES lab_route (route_id) ON DELETE CASCADE,
  text          TEXT    NOT NULL CHECK (length(text) BETWEEN 1 AND 1000),
  origin        TEXT    NOT NULL CHECK (origin IN ('user','node','reference')),
  node_id       TEXT    REFERENCES strata_node (node_id) ON DELETE SET NULL,
  reference_id  TEXT    REFERENCES history_reference (reference_id) ON DELETE RESTRICT,
  check_kind    TEXT    CHECK (check_kind IN ('weeks')),  -- 由周数检查判断（V9）
  status        TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active','removed','irrelevant')),
  sort_order    INTEGER NOT NULL,
  revision      INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  removed_at    INTEGER,
  CHECK ((status = 'active') = (removed_at IS NULL))
) STRICT;
CREATE INDEX idx_reason_route ON lab_reason (route_id, sort_order) WHERE status = 'active';

-- @store matter
-- 理由 → 条件（多对多，V1）：条件取 holds_when_value 时理由成立。
CREATE TABLE reason_condition (
  reason_id         TEXT    NOT NULL REFERENCES lab_reason (reason_id) ON DELETE CASCADE,
  condition_id      TEXT    NOT NULL REFERENCES lab_condition (condition_id) ON DELETE CASCADE,
  holds_when_value  INTEGER NOT NULL CHECK (holds_when_value IN (0,1)),
  PRIMARY KEY (reason_id, condition_id)
) STRICT;
CREATE INDEX idx_reason_condition_cond ON reason_condition (condition_id);

-- @store matter
-- 数值变量（周数）与自定义变量（V9、V18②）：只用于程序检查，不参与情景组合。
CREATE TABLE lab_variable (
  variable_id          TEXT    PRIMARY KEY,
  matter_id            TEXT    NOT NULL REFERENCES matter_state (matter_id) ON DELETE RESTRICT,
  origin               TEXT    NOT NULL CHECK (origin IN ('metric','custom')),
  metric_key           TEXT,                  -- 场景配置中的周数项，origin = metric 必填
  label                TEXT    NOT NULL CHECK (length(label) BETWEEN 1 AND 100),
  kind                 TEXT    NOT NULL CHECK (kind IN ('binary','select','number','constraint')),
  hint                 TEXT    NOT NULL DEFAULT '',
  spec_json            TEXT    NOT NULL,      -- {min,max,step,unit,options,rule:{routeIds,operator,target}}
  current_value_json   TEXT,                  -- LabValue：序号、数字、文字或 null
  baseline_value_json  TEXT,
  fixed_value_json     TEXT,                  -- 固定条件（不可拖动）
  sort_order           INTEGER NOT NULL,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL,
  CHECK (origin <> 'metric' OR metric_key IS NOT NULL),
  UNIQUE (matter_id, label)
) STRICT;

-- @store matter
-- 直达岔路的候选（V19⑤）：start 时由 A1 生成。
CREATE TABLE lab_candidate (
  candidate_id  TEXT    PRIMARY KEY,
  matter_id     TEXT    NOT NULL REFERENCES matter_state (matter_id) ON DELETE RESTRICT,
  kind          TEXT    NOT NULL CHECK (kind IN ('route','condition')),
  text          TEXT    NOT NULL,
  value_a       TEXT,
  value_b       TEXT,
  task_id       TEXT    REFERENCES gen_task (task_id) ON DELETE RESTRICT,
  sort_order    INTEGER NOT NULL,
  created_at    INTEGER NOT NULL,
  CHECK (kind = 'route' OR (value_a IS NOT NULL AND value_b IS NOT NULL))
) STRICT;

-- @store matter
-- 从时间机器引用到本事项的版本（§8.2.6、待决 6）。scope_json 为引用时复制的理由和条件。
CREATE TABLE history_reference (
  reference_id      TEXT    PRIMARY KEY,
  matter_id         TEXT    NOT NULL REFERENCES matter_state (matter_id) ON DELETE RESTRICT,
  judgment_id       TEXT    NOT NULL,         -- 访客级，不建外键
  version_id        TEXT    NOT NULL,
  authorization_id  TEXT    NOT NULL,
  label             TEXT    NOT NULL,         -- 「来自时间机器 · 日期 · 版本」
  scope_json        TEXT,                     -- {"reasons":[...],"conditions":[...]}；撤销后清空
  status            TEXT    NOT NULL CHECK (status IN ('active','revoked')),
  referenced_at     INTEGER NOT NULL,
  revoked_at        INTEGER,
  CHECK ((status = 'active') = (revoked_at IS NULL)),
  CHECK ((status = 'active') = (scope_json IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX uq_reference_active ON history_reference (matter_id, version_id) WHERE status = 'active';

-- @store matter
-- 固定对比（pin）与保存情景（saved）：不可变快照；保存情景附 A5 解释（V19③）。
CREATE TABLE scenario_snapshot (
  snapshot_id              TEXT    PRIMARY KEY,
  matter_id                TEXT    NOT NULL REFERENCES matter_state (matter_id) ON DELETE RESTRICT,
  kind                     TEXT    NOT NULL CHECK (kind IN ('pin','saved')),
  name                     TEXT    CHECK (name IS NULL OR length(name) BETWEEN 1 AND 100),
  base_snapshot_id         TEXT    REFERENCES scenario_snapshot (snapshot_id) ON DELETE SET NULL, -- 「用新条件重算」的来源
  snapshot_schema_version  INTEGER NOT NULL,
  snapshot_json            TEXT    NOT NULL,  -- 条件、取值、变量、各路理由结果、周数
  explanation_status       TEXT    NOT NULL DEFAULT 'none'
                           CHECK (explanation_status IN ('none','pending','ready','fallback','failed')),
  explanation_json         TEXT,              -- {"text","uncertainty","cited_ids","history_hint"}
  explanation_task_id      TEXT    REFERENCES gen_task (task_id) ON DELETE RESTRICT,
  created_at               INTEGER NOT NULL,
  updated_at               INTEGER NOT NULL,
  CHECK (kind = 'pin' OR name IS NOT NULL),
  CHECK (kind = 'saved' OR explanation_status = 'none'),
  CHECK (explanation_status NOT IN ('ready','fallback') OR explanation_json IS NOT NULL)
) STRICT;
CREATE INDEX idx_snapshot_matter ON scenario_snapshot (matter_id, created_at);

-- @store matter
-- 快照里用到了哪些历史引用（用于实时判断「引用已撤销」）。
CREATE TABLE snapshot_reference (
  snapshot_id   TEXT NOT NULL REFERENCES scenario_snapshot (snapshot_id) ON DELETE CASCADE,
  reference_id  TEXT NOT NULL REFERENCES history_reference (reference_id) ON DELETE CASCADE,
  PRIMARY KEY (snapshot_id, reference_id)
) STRICT;

-- @store matter
-- 事实更正与撤销（BR-15）：一次更正一行，撤销写在同一行（03 §1 决定 1）。
-- 历史选项序号 -1 表示重配后原文已消失，两个前值的 NULL 表示原本无值。
CREATE TABLE fact_correction (
  correction_id      TEXT    PRIMARY KEY,
  matter_id          TEXT    NOT NULL REFERENCES matter_state (matter_id) ON DELETE RESTRICT,
  condition_id       TEXT    NOT NULL REFERENCES lab_condition (condition_id) ON DELETE RESTRICT,
  previous_verified  INTEGER CHECK (previous_verified IN (-1,0,1)),  -- 更正前的已核实值，空 = 原先未核实
  previous_current   INTEGER CHECK (previous_current IN (-1,0,1)),   -- 更正前的当前取值
  new_value          INTEGER NOT NULL CHECK (new_value IN (-1,0,1)),
  node_id            TEXT    REFERENCES strata_node (node_id) ON DELETE SET NULL,
  previous_node_status TEXT  CHECK (previous_node_status IN ('candidate','accepted','edited','irrelevant')),
  via                TEXT    NOT NULL CHECK (via IN ('assistant','direct')),
  source_message_id  TEXT    REFERENCES message (message_id) ON DELETE RESTRICT,
  created_at         INTEGER NOT NULL,
  undone_at          INTEGER
) STRICT;
CREATE INDEX idx_correction_condition ON fact_correction (matter_id, condition_id, created_at);

-- @store matter
-- 待确认卡（V19②、§5.3.4）：偏好或理由变化，用户点「确认 / 不改」后才生效。
CREATE TABLE pending_change (
  change_id          TEXT    PRIMARY KEY,
  matter_id          TEXT    NOT NULL REFERENCES matter_state (matter_id) ON DELETE RESTRICT,
  from_node_id       TEXT    REFERENCES strata_node (node_id) ON DELETE SET NULL,
  from_reason_id     TEXT    REFERENCES lab_reason (reason_id) ON DELETE SET NULL,
  from_text          TEXT    NOT NULL,        -- 卡片展示的旧理由
  to_text            TEXT    NOT NULL CHECK (length(to_text) BETWEEN 1 AND 1000),
  quote              TEXT    NOT NULL,        -- 用户原话
  source_message_id  TEXT    NOT NULL REFERENCES message (message_id) ON DELETE RESTRICT,
  status             TEXT    NOT NULL CHECK (status IN ('pending','confirmed','kept')),
  result_node_id     TEXT    REFERENCES strata_node (node_id) ON DELETE SET NULL,  -- 确认后写入的新理由节点
  revision           INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  task_id            TEXT    REFERENCES gen_task (task_id) ON DELETE RESTRICT,
  created_at         INTEGER NOT NULL,
  resolved_at        INTEGER,
  CHECK ((status = 'pending') = (resolved_at IS NULL))
) STRICT;
CREATE INDEX idx_pending_open ON pending_change (matter_id) WHERE status = 'pending';

-- =====================================================================
-- 4. 通用表（访客级与事项级各一份；母项目可直接沿用）
-- =====================================================================

-- @store both
-- watch / subscribe 的事件日志：scope_id 为 matter_id（事项事件）或 user_id（工作区事件）。
CREATE TABLE event_log (
  scope_id      TEXT    NOT NULL,
  seq           INTEGER NOT NULL CHECK (seq >= 1),
  event_type    TEXT    NOT NULL CHECK (event_type IN ('snapshot','patch','message','text','node','gone','workspace')),
  payload_json  TEXT    NOT NULL,              -- 有版本的事件载荷，见 04 §3
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (scope_id, seq)
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_event_created ON event_log (created_at);

-- @store both
-- 序号高水位：访客级工作区事件用（事项级的高水位在 matter_state.seq_high）。
CREATE TABLE event_scope (
  scope_id         TEXT    PRIMARY KEY,
  seq_high         INTEGER NOT NULL DEFAULT 0 CHECK (seq_high >= 0),
  event_floor_seq  INTEGER NOT NULL DEFAULT 0 CHECK (event_floor_seq >= 0)
) STRICT;

-- @store both
-- requestId 幂等（API-07、API-08）：只存摘要和结果编号，不存内容。
CREATE TABLE idempotency_record (
  user_id         TEXT    NOT NULL,
  scope_id        TEXT    NOT NULL,           -- 'visitor' 或 matter_id
  request_id      TEXT    NOT NULL CHECK (length(request_id) BETWEEN 8 AND 64),
  command_type    TEXT    NOT NULL,
  request_digest  TEXT    NOT NULL CHECK (length(request_digest) = 64),  -- SHA-256 十六进制
  status          TEXT    NOT NULL CHECK (status IN ('processing','completed','failed')),
  http_status     INTEGER,
  result_json     TEXT,                        -- 只含编号与状态，如 {"created":"…","taskId":"…"}
  error_code      TEXT,
  task_id         TEXT,
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,            -- 常规回执保留 24 小时；未核清的在途操作不清除
  PRIMARY KEY (user_id, scope_id, request_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_idem_expiry ON idempotency_record (expires_at);

-- @store both
-- 生成任务（OpenDot #3）：进行中 / 完成 / 失败 / 不确定。剖面链 A2 → A3_1 → A3_2 → A4 共用 chain_id。
CREATE TABLE gen_task (
  task_id             TEXT    PRIMARY KEY,
  user_id             TEXT    NOT NULL,
  matter_id           TEXT,                    -- A6 在访客级时可为空
  call_kind           TEXT    NOT NULL CHECK (call_kind IN ('A1','A2','A3','A4','A5','A6')),
  purpose             TEXT    NOT NULL CHECK (purpose IN ('ask_next','start_candidates','classify_fact',
                                    'material_check','board_nodes','blind_review','scenario_explain',
                                    'assist_answer','change_explain')),
  chain_id            TEXT,
  chain_step          TEXT    CHECK (chain_step IN ('A2','A3_1','A3_2','A4')),
  target_id           TEXT,                    -- 产出写入的对象，如 message_id、snapshot_id
  trigger_request_id  TEXT,
  status              TEXT    NOT NULL CHECK (status IN ('pending','running','completed','failed','uncertain','cancelled')),
  attempt_count       INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts        INTEGER NOT NULL CHECK (max_attempts >= 1),
  deadline_at         INTEGER NOT NULL,        -- 时间预算（API-16）
  error_code          TEXT,
  input_digest        TEXT,                    -- 组装后输入的 SHA-256，不存输入本身
  output_count        INTEGER NOT NULL DEFAULT 0 CHECK (output_count >= 0),  -- 已写入的产出条数
  created_at          INTEGER NOT NULL,
  started_at          INTEGER,
  completed_at        INTEGER,
  updated_at          INTEGER NOT NULL,
  CHECK ((chain_id IS NULL) = (chain_step IS NULL))
) STRICT;
CREATE INDEX idx_task_matter ON gen_task (matter_id, status, created_at);
CREATE INDEX idx_task_chain ON gen_task (chain_id, chain_step);

-- @store both
-- 单次模型调用；重试新建一行（§8.3.2 Task Run）。数字指标写 turn_metric，这里只存状态。
-- 每行对应一个以 run_id 命名的临时 PiRunDO（03 决定 8）；runtime_purged_at 记录它已被 deleteAll。
CREATE TABLE gen_run (
  run_id          TEXT    PRIMARY KEY,
  task_id         TEXT    NOT NULL REFERENCES gen_task (task_id) ON DELETE CASCADE,
  attempt         INTEGER NOT NULL CHECK (attempt >= 1),
  model_name      TEXT    NOT NULL,
  prompt_version  TEXT    NOT NULL,
  schema_version  TEXT    NOT NULL,
  status          TEXT    NOT NULL CHECK (status IN ('running','completed','failed','uncertain','cancelled')),
  error_code      TEXT,
  started_at      INTEGER NOT NULL,
  completed_at    INTEGER,
  runtime_purged_at INTEGER,                   -- 临时 Pi 对象已清空；为空且已结束的由 purge_run 作业补清
  UNIQUE (task_id, attempt)
) STRICT;
CREATE INDEX idx_run_unpurged ON gen_run (task_id) WHERE runtime_purged_at IS NULL;

-- @store both
-- 跨存储作业（DB-06）。保存状态通知的载荷含工作区事件序号和保存状态。
CREATE TABLE cross_store_job (
  job_id           TEXT    PRIMARY KEY,
  kind             TEXT    NOT NULL CHECK (kind IN ('mirror_matter','sync_save_state','revoke_reference',
                                                   'purge_matter','purge_visitor','check_authorization',
                                                   'mirror_archive_explanation','purge_run')),
  target_scope_id  TEXT    NOT NULL,
  payload_json     TEXT    NOT NULL,
  status           TEXT    NOT NULL CHECK (status IN ('pending','done','failed')),
  attempt_count    INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  INTEGER NOT NULL,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
) STRICT;
CREATE INDEX idx_job_due ON cross_store_job (status, next_attempt_at);

INSERT INTO schema_migration (version, name, applied_at) VALUES (1, '0001_init', CAST(unixepoch('subsec') * 1000 AS INTEGER));
