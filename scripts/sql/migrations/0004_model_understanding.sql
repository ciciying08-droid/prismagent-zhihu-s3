-- A1.v4 starts with no prior assessment. The old adjustment has no absolute-score meaning.
ALTER TABLE matter_state DROP COLUMN understanding_adjust;
ALTER TABLE matter_state DROP COLUMN adjust_reason;
ALTER TABLE matter_state ADD COLUMN understanding INTEGER NOT NULL DEFAULT 0 CHECK (understanding BETWEEN 0 AND 100);
ALTER TABLE matter_state ADD COLUMN understanding_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE matter_state ADD COLUMN is_understanding_enough INTEGER NOT NULL DEFAULT 0 CHECK (is_understanding_enough IN (0,1));

-- Force existing SSE cursors to receive the new projection, retaining the sequence high-water mark.
DELETE FROM event_log WHERE scope_id IN (SELECT matter_id FROM matter_state);
UPDATE matter_state SET event_floor_seq = seq_high + 1, seq_high = seq_high + 1;
