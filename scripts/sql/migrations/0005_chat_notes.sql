-- T-CHAT（C2）：A1.chat 的笔记写入了解清单，origin 增加 note，并记录 none/unsure 状态，记下后不再追问。
-- SQLite 不能修改 CHECK，按官方步骤重建 checklist_item；没有其他表引用它，外键保持开启。
CREATE TABLE checklist_item_v5 (
  matter_id          TEXT    NOT NULL REFERENCES matter_state (matter_id) ON DELETE RESTRICT,
  slot               TEXT    NOT NULL CHECK (slot IN ('topic','routes','lean','reason','limit','deadline','experience')),
  value_text         TEXT,
  status             TEXT    NOT NULL CHECK (status IN ('confirmed','retracted')),
  origin             TEXT    NOT NULL CHECK (origin IN ('answer','profile','lab','claim_edit','start','note')),
  source_message_id  TEXT    REFERENCES message (message_id) ON DELETE RESTRICT,
  profile_id         TEXT,
  note_status        TEXT    CHECK (note_status IN ('answered','none','unsure')),
  updated_at         INTEGER NOT NULL,
  PRIMARY KEY (matter_id, slot),
  CHECK (status = 'retracted' OR value_text IS NOT NULL),
  CHECK (note_status IS NULL OR origin = 'note')
) STRICT;
INSERT INTO checklist_item_v5 (matter_id, slot, value_text, status, origin, source_message_id, profile_id, updated_at)
  SELECT matter_id, slot, value_text, status, origin, source_message_id, profile_id, updated_at FROM checklist_item;
DROP TABLE checklist_item;
ALTER TABLE checklist_item_v5 RENAME TO checklist_item;

-- A1.chat 提问前的一句复述，随问题显示。
ALTER TABLE message ADD COLUMN reflection_text TEXT CHECK (reflection_text IS NULL OR length(reflection_text) <= 200);
