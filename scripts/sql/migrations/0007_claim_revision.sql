-- 已核对版本未知时保留 NULL。版本 1 的节点从未修订，可以沿用旧关系。
ALTER TABLE evidence_relation ADD COLUMN claim_revision INTEGER CHECK (claim_revision >= 1);
ALTER TABLE evidence_relation ADD COLUMN recheck_task_id TEXT REFERENCES gen_task (task_id) ON DELETE RESTRICT;
UPDATE evidence_relation SET claim_revision=1
  WHERE claim_node_id IN (SELECT node_id FROM strata_node WHERE revision=1);

-- 允许保留待关联的理由。重建外键表，保留理由的条件和待确认记录。
ALTER TABLE lab_reason RENAME TO lab_reason_0006;
ALTER TABLE reason_condition RENAME TO reason_condition_0006;
ALTER TABLE pending_change RENAME TO pending_change_0006;

CREATE TABLE lab_reason (
  reason_id     TEXT    PRIMARY KEY,
  matter_id     TEXT    NOT NULL REFERENCES matter_state (matter_id) ON DELETE RESTRICT,
  route_id      TEXT    REFERENCES lab_route (route_id) ON DELETE SET NULL,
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

CREATE TABLE reason_condition (
  reason_id         TEXT    NOT NULL REFERENCES lab_reason (reason_id) ON DELETE CASCADE,
  condition_id      TEXT    NOT NULL REFERENCES lab_condition (condition_id) ON DELETE CASCADE,
  holds_when_value  INTEGER NOT NULL CHECK (holds_when_value IN (0,1)),
  PRIMARY KEY (reason_id, condition_id)
) STRICT;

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

INSERT INTO lab_reason
SELECT r.reason_id,r.matter_id,
  CASE WHEN EXISTS (
    SELECT 1 FROM lab_route l JOIN strata_node n ON n.node_id=l.node_id AND n.matter_id=l.matter_id
    JOIN node_basis b ON (b.node_id=r.node_id AND b.target_node_id=n.node_id)
      OR (b.target_node_id=r.node_id AND b.node_id=n.node_id)
    WHERE l.route_id=r.route_id AND l.matter_id=r.matter_id AND n.status<>'irrelevant' AND n.visibility='visible'
  ) THEN r.route_id END,
  r.text,r.origin,r.node_id,r.reference_id,r.check_kind,r.status,r.sort_order,r.revision,r.created_at,r.updated_at,r.removed_at
FROM lab_reason_0006 r;
INSERT INTO reason_condition SELECT * FROM reason_condition_0006;
INSERT INTO pending_change SELECT * FROM pending_change_0006;
DROP TABLE pending_change_0006;
DROP TABLE reason_condition_0006;
DROP TABLE lab_reason_0006;
CREATE INDEX idx_reason_route ON lab_reason (route_id, sort_order) WHERE status = 'active';
CREATE INDEX idx_reason_condition_cond ON reason_condition (condition_id);
CREATE INDEX idx_pending_open ON pending_change (matter_id) WHERE status = 'pending';

-- 旧的增量含按旧规则投影的关系。让旧游标从当前快照恢复，保留序号高水位。
DELETE FROM event_log WHERE scope_id IN (SELECT matter_id FROM matter_state);
UPDATE matter_state SET event_floor_seq=seq_high+1;
