-- A2.v4 为每条材料与主张的关系写一句不超过 20 字的标题，证据卡收起时只显示这一行。旧关系留空，前端退回来源标题。
ALTER TABLE evidence_relation ADD COLUMN headline_text TEXT;
