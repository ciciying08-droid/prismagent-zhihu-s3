-- 登记路线并沿用岔路和剖面已经分发的编号。
CREATE TABLE matter_route (
  route_id           TEXT PRIMARY KEY,
  matter_id          TEXT NOT NULL REFERENCES matter_state (matter_id) ON DELETE RESTRICT,
  label              TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 200),
  detail             TEXT,
  status             TEXT NOT NULL CHECK (status IN ('candidate','accepted','withdrawn')),
  origin             TEXT NOT NULL CHECK (origin IN ('user','ai','reference')),
  is_lean            INTEGER NOT NULL DEFAULT 0 CHECK (is_lean IN (0,1)),
  quote              TEXT NOT NULL DEFAULT '',
  source_message_id  TEXT REFERENCES message (message_id) ON DELETE RESTRICT,
  topic_revision     INTEGER NOT NULL DEFAULT 1,
  sort_order         INTEGER NOT NULL,
  revision           INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  withdrawn_at       INTEGER,
  CHECK ((status = 'withdrawn') = (withdrawn_at IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX uq_matter_route_lean ON matter_route (matter_id)
  WHERE is_lean=1 AND status='accepted';
CREATE INDEX idx_matter_route_status ON matter_route (matter_id,status,sort_order);

INSERT INTO matter_route
  (route_id,matter_id,label,detail,status,origin,quote,source_message_id,topic_revision,sort_order,created_at,updated_at)
SELECT r.route_id,r.matter_id,substr(r.text,1,200),CASE WHEN length(r.text)>200 THEN r.text END,
  'accepted',CASE r.origin WHEN 'direct' THEN 'user' WHEN 'candidate' THEN 'ai'
    ELSE CASE n.origin WHEN 'user' THEN 'user' WHEN 'reference' THEN 'reference' ELSE 'ai' END END,
  COALESCE(n.quote,''),n.source_message_id,m.topic_revision,r.sort_order,r.created_at,r.updated_at
FROM lab_route r JOIN matter_state m USING(matter_id)
LEFT JOIN strata_node n ON n.node_id=r.node_id AND n.matter_id=r.matter_id;

INSERT INTO matter_route
  (route_id,matter_id,label,detail,status,origin,quote,source_message_id,topic_revision,sort_order,created_at,updated_at)
SELECT n.node_id,n.matter_id,substr(n.text,1,200),CASE WHEN length(n.text)>200 THEN n.text END,
  CASE WHEN n.origin='user' THEN 'accepted' ELSE 'candidate' END,
  CASE WHEN n.origin='pending' THEN 'ai' ELSE n.origin END,n.quote,n.source_message_id,m.topic_revision,
  COALESCE((SELECT MAX(r.sort_order)+1 FROM lab_route r WHERE r.matter_id=n.matter_id),0)
    + ROW_NUMBER() OVER (PARTITION BY n.matter_id ORDER BY n.created_at,n.node_id),
  n.created_at,n.updated_at
FROM strata_node n JOIN matter_state m USING(matter_id)
WHERE n.kind='route' AND n.visibility='visible' AND n.status<>'irrelevant' AND n.origin<>'pending'
  AND NOT EXISTS (SELECT 1 FROM lab_route r WHERE r.matter_id=n.matter_id AND r.node_id=n.node_id);

ALTER TABLE strata_node ADD COLUMN route_id TEXT REFERENCES matter_route (route_id) ON DELETE SET NULL;
CREATE INDEX idx_strata_route ON strata_node (route_id) WHERE route_id IS NOT NULL;
UPDATE strata_node AS n SET route_id=COALESCE(
  (SELECT r.route_id FROM lab_route r WHERE r.node_id=n.node_id AND r.matter_id=n.matter_id ORDER BY r.sort_order,r.route_id LIMIT 1),
  (SELECT r.route_id FROM matter_route r WHERE r.route_id=n.node_id AND r.matter_id=n.matter_id))
WHERE n.kind='route';
UPDATE strata_node SET text='路线' WHERE route_id IS NOT NULL;
UPDATE matter_route SET is_lean=1 WHERE route_id IN (
  SELECT route_id FROM (
    SELECT r.route_id,ROW_NUMBER() OVER (PARTITION BY r.matter_id
      ORDER BY l.route_id IS NULL,r.sort_order,r.route_id) AS rank
    FROM matter_route r LEFT JOIN lab_route l USING(route_id)
    WHERE r.status='accepted' AND EXISTS (SELECT 1 FROM strata_node n WHERE n.route_id=r.route_id AND n.is_lean=1)
  ) WHERE rank=1
);

-- 依序重建引用链，保留外键校验。
ALTER TABLE lab_route RENAME TO lab_route_0007;
ALTER TABLE lab_reason RENAME TO lab_reason_0007;
ALTER TABLE reason_condition RENAME TO reason_condition_0007;
ALTER TABLE pending_change RENAME TO pending_change_0007;

CREATE TABLE lab_route (
  route_id      TEXT PRIMARY KEY REFERENCES matter_route (route_id) ON DELETE CASCADE,
  matter_id     TEXT NOT NULL REFERENCES matter_state (matter_id) ON DELETE RESTRICT,
  sort_order    INTEGER NOT NULL,
  is_carried    INTEGER NOT NULL DEFAULT 0 CHECK (is_carried IN (0,1)),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
) STRICT;

CREATE TABLE lab_reason (
  reason_id     TEXT    PRIMARY KEY,
  matter_id     TEXT    NOT NULL REFERENCES matter_state (matter_id) ON DELETE RESTRICT,
  route_id      TEXT    REFERENCES matter_route (route_id) ON DELETE SET NULL,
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

INSERT INTO lab_route SELECT route_id,matter_id,sort_order,is_carried,created_at,updated_at FROM lab_route_0007;
INSERT INTO lab_reason SELECT * FROM lab_reason_0007;
INSERT INTO reason_condition SELECT * FROM reason_condition_0007;
INSERT INTO pending_change SELECT * FROM pending_change_0007;
DROP TABLE pending_change_0007;
DROP TABLE reason_condition_0007;
DROP TABLE lab_reason_0007;
DROP TABLE lab_route_0007;
CREATE INDEX idx_route_matter ON lab_route (matter_id,sort_order);
CREATE INDEX idx_reason_route ON lab_reason (route_id,sort_order) WHERE status='active';
CREATE INDEX idx_reason_condition_cond ON reason_condition (condition_id);
CREATE INDEX idx_pending_open ON pending_change (matter_id) WHERE status='pending';

ALTER TABLE lab_condition ADD COLUMN detail TEXT;
ALTER TABLE lab_condition ADD COLUMN status TEXT NOT NULL DEFAULT 'accepted' CHECK (status IN ('candidate','accepted','withdrawn'));
ALTER TABLE lab_condition ADD COLUMN quote TEXT NOT NULL DEFAULT '';
ALTER TABLE lab_condition ADD COLUMN source_message_id TEXT REFERENCES message (message_id) ON DELETE RESTRICT;

-- 短名允许相同，旧长名可能共享前 12 字，区分依据是 condition_id。
DROP INDEX uq_condition_label;
UPDATE lab_condition SET detail=label,label=substr(label,1,12)
WHERE origin='direct' AND value_a='成立' AND value_b='不成立'
  AND (condition_id LIKE 'review/%' OR length(label)>12);

CREATE TABLE condition_effect (
  condition_id   TEXT NOT NULL REFERENCES lab_condition (condition_id) ON DELETE CASCADE,
  route_id       TEXT NOT NULL REFERENCES matter_route (route_id) ON DELETE CASCADE,
  value          INTEGER NOT NULL CHECK (value IN (0,1)),
  effect         TEXT NOT NULL CHECK (effect IN ('favor','against','none')),
  note           TEXT NOT NULL DEFAULT '',
  origin         TEXT NOT NULL CHECK (origin IN ('ai','user')),
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (condition_id,route_id,value)
) STRICT;
CREATE INDEX idx_condition_effect_route ON condition_effect (route_id);

-- 旧直达候选从未进入岔路，迁移后仍需要用户确认。
INSERT OR IGNORE INTO matter_route
  (route_id,matter_id,label,detail,status,origin,topic_revision,sort_order,created_at,updated_at)
SELECT c.candidate_id,c.matter_id,substr(c.text,1,16),c.text,'candidate','ai',m.topic_revision,
  10000+c.sort_order,c.created_at,c.created_at
FROM lab_candidate c JOIN matter_state m USING(matter_id)
WHERE c.kind='route' AND trim(c.text)<>'' AND NOT EXISTS (
  SELECT 1 FROM matter_route r WHERE r.matter_id=c.matter_id AND r.label=c.text
);
INSERT OR IGNORE INTO lab_condition
  (condition_id,matter_id,label,detail,value_a,value_b,status,origin,sort_order,created_at,updated_at)
SELECT c.candidate_id,c.matter_id,substr(c.text,1,12),c.text,substr(c.value_a,1,8),substr(c.value_b,1,8),
  'candidate','candidate',10000+c.sort_order,c.created_at,c.created_at
FROM lab_candidate c
WHERE c.kind='condition' AND trim(c.text)<>'' AND trim(c.value_a)<>'' AND trim(c.value_b)<>''
  AND substr(c.value_a,1,8)<>substr(c.value_b,1,8)
  AND NOT EXISTS (
    SELECT 1 FROM lab_condition r WHERE r.matter_id=c.matter_id AND r.label IN (c.text,substr(c.text,1,12))
  );

UPDATE matter_state SET lab_setup_json=NULL;
DELETE FROM event_log WHERE scope_id IN (SELECT matter_id FROM matter_state);
UPDATE matter_state SET event_floor_seq=seq_high+1;
