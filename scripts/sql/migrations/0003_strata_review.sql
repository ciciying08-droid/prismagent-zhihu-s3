-- Version 2 is reserved for the global metrics ledger.
ALTER TABLE strata_annotation ADD COLUMN review_json TEXT CHECK (review_json IS NULL OR json_valid(review_json));
ALTER TABLE strata_annotation ADD COLUMN review_revision INTEGER NOT NULL DEFAULT 0;
