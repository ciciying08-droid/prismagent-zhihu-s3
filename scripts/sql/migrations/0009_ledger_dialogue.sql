-- L3: version the decision scope independently from editable topic text.
ALTER TABLE matter_state ADD COLUMN topic_basis_revision INTEGER NOT NULL DEFAULT 1 CHECK (topic_basis_revision >= 1);
ALTER TABLE matter_state ADD COLUMN dialogue_topic_revision INTEGER NOT NULL DEFAULT 1 CHECK (dialogue_topic_revision >= 1);
ALTER TABLE matter_state ADD COLUMN board_topic_revision INTEGER CHECK (board_topic_revision >= 1);
ALTER TABLE matter_state ADD COLUMN lab_topic_revision INTEGER CHECK (lab_topic_revision >= 1);
UPDATE matter_state SET
  board_topic_revision = CASE WHEN EXISTS (SELECT 1 FROM strata_node n WHERE n.matter_id=matter_state.matter_id)
    OR EXISTS (SELECT 1 FROM gen_task t WHERE t.matter_id=matter_state.matter_id AND t.chain_id IS NOT NULL) THEN 1 END,
  lab_topic_revision = CASE WHEN lab_ready=1 OR EXISTS (SELECT 1 FROM lab_route r WHERE r.matter_id=matter_state.matter_id) THEN 1 END;

-- In L2 this column tracked edits to the wording. Every L2 route shares the original decision scope.
UPDATE matter_route SET topic_revision=1 WHERE topic_revision<>1;
DROP INDEX uq_matter_route_lean;
CREATE UNIQUE INDEX uq_matter_route_lean ON matter_route(matter_id,topic_revision)
  WHERE is_lean=1 AND status='accepted';

ALTER TABLE lab_reason ADD COLUMN suggested_route_id TEXT REFERENCES matter_route(route_id) ON DELETE SET NULL
  CHECK (suggested_route_id IS NULL OR route_id IS NULL);
ALTER TABLE lab_reason ADD COLUMN source_message_id TEXT REFERENCES message(message_id) ON DELETE RESTRICT;
ALTER TABLE lab_reason ADD COLUMN quote TEXT NOT NULL DEFAULT '';

CREATE TABLE checklist_item_l3 (
  matter_id TEXT NOT NULL REFERENCES matter_state(matter_id) ON DELETE RESTRICT,
  slot TEXT NOT NULL CHECK (slot IN ('topic','routes','lean','reason','limit','deadline','experience')),
  value_text TEXT,
  status TEXT NOT NULL CHECK (status IN ('confirmed','retracted')),
  origin TEXT NOT NULL CHECK (origin IN ('answer','profile','lab','claim_edit','start','note')),
  source_message_id TEXT REFERENCES message(message_id) ON DELETE RESTRICT,
  profile_id TEXT,
  note_status TEXT CHECK (note_status IN ('answered','none','unsure')),
  updated_at INTEGER NOT NULL,
  topic_revision INTEGER NOT NULL DEFAULT 1 CHECK (topic_revision >= 1),
  carried_from_topic_revision INTEGER CHECK (carried_from_topic_revision < topic_revision AND carried_from_topic_revision >= 1),
  PRIMARY KEY (matter_id,topic_revision,slot),
  CHECK (status='retracted' OR value_text IS NOT NULL),
  CHECK (note_status IS NULL OR origin='note')
) STRICT;
INSERT INTO checklist_item_l3(matter_id,slot,value_text,status,origin,source_message_id,profile_id,note_status,updated_at)
  SELECT matter_id,slot,value_text,status,origin,source_message_id,profile_id,note_status,updated_at FROM checklist_item;
DROP TABLE checklist_item;
ALTER TABLE checklist_item_l3 RENAME TO checklist_item;

-- Existing objects belong to the original scope. New matter-owned writes are
-- stamped inside their insertion transaction, including background task outputs.
ALTER TABLE message ADD COLUMN topic_revision INTEGER NOT NULL DEFAULT 1 CHECK (topic_revision >= 1);
CREATE TRIGGER stamp_message_topic AFTER INSERT ON message
  WHEN NEW.matter_id IS NOT NULL
BEGIN
  UPDATE message SET topic_revision=(SELECT topic_basis_revision FROM matter_state WHERE matter_id=NEW.matter_id)
    WHERE message_id=NEW.message_id;
END;

ALTER TABLE gen_task ADD COLUMN topic_revision INTEGER NOT NULL DEFAULT 1 CHECK (topic_revision >= 1);
CREATE TRIGGER stamp_gen_task_topic AFTER INSERT ON gen_task
  WHEN NEW.matter_id IS NOT NULL
BEGIN
  UPDATE gen_task SET topic_revision=(SELECT topic_basis_revision FROM matter_state WHERE matter_id=NEW.matter_id)
    WHERE task_id=NEW.task_id;
END;

ALTER TABLE strata_node ADD COLUMN topic_revision INTEGER NOT NULL DEFAULT 1 CHECK (topic_revision >= 1);
CREATE TRIGGER stamp_strata_node_topic AFTER INSERT ON strata_node
  WHEN NEW.matter_id IS NOT NULL
BEGIN
  UPDATE strata_node SET topic_revision=(SELECT topic_basis_revision FROM matter_state WHERE matter_id=NEW.matter_id)
    WHERE node_id=NEW.node_id;
END;

ALTER TABLE lab_condition ADD COLUMN topic_revision INTEGER NOT NULL DEFAULT 1 CHECK (topic_revision >= 1);
CREATE TRIGGER stamp_lab_condition_topic AFTER INSERT ON lab_condition
  WHEN NEW.matter_id IS NOT NULL
BEGIN
  UPDATE lab_condition SET topic_revision=(SELECT topic_basis_revision FROM matter_state WHERE matter_id=NEW.matter_id)
    WHERE condition_id=NEW.condition_id;
END;

ALTER TABLE lab_reason ADD COLUMN topic_revision INTEGER NOT NULL DEFAULT 1 CHECK (topic_revision >= 1);
CREATE TRIGGER stamp_lab_reason_topic AFTER INSERT ON lab_reason
  WHEN NEW.matter_id IS NOT NULL
BEGIN
  UPDATE lab_reason SET topic_revision=(SELECT topic_basis_revision FROM matter_state WHERE matter_id=NEW.matter_id)
    WHERE reason_id=NEW.reason_id;
END;

CREATE TABLE lab_variable_l3 (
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
  topic_revision       INTEGER NOT NULL DEFAULT 1 CHECK (topic_revision >= 1),
  CHECK (origin <> 'metric' OR metric_key IS NOT NULL),
  UNIQUE (matter_id, topic_revision, label)
) STRICT;
INSERT INTO lab_variable_l3(variable_id,matter_id,origin,metric_key,label,kind,hint,spec_json,current_value_json,
    baseline_value_json,fixed_value_json,sort_order,created_at,updated_at)
  SELECT variable_id,matter_id,origin,metric_key,label,kind,hint,spec_json,current_value_json,
    baseline_value_json,fixed_value_json,sort_order,created_at,updated_at FROM lab_variable;
DROP TABLE lab_variable;
ALTER TABLE lab_variable_l3 RENAME TO lab_variable;
CREATE TRIGGER stamp_lab_variable_topic AFTER INSERT ON lab_variable
  WHEN NEW.matter_id IS NOT NULL
BEGIN
  UPDATE lab_variable SET topic_revision=(SELECT topic_basis_revision FROM matter_state WHERE matter_id=NEW.matter_id)
    WHERE variable_id=NEW.variable_id;
END;

ALTER TABLE pending_change ADD COLUMN topic_revision INTEGER NOT NULL DEFAULT 1 CHECK (topic_revision >= 1);
CREATE TRIGGER stamp_pending_change_topic AFTER INSERT ON pending_change
  WHEN NEW.matter_id IS NOT NULL
BEGIN
  UPDATE pending_change SET topic_revision=(SELECT topic_basis_revision FROM matter_state WHERE matter_id=NEW.matter_id)
    WHERE change_id=NEW.change_id;
END;

CREATE INDEX idx_message_topic ON message(matter_id,topic_revision,created_at);
DELETE FROM event_log;
UPDATE matter_state SET event_floor_seq=seq_high+1;
