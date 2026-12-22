-- Second half of migration 034, in its own transaction because a value added by
-- ALTER TYPE ... ADD VALUE cannot be used in the transaction that added it.
-- ASSUMPTION (BLOCKED(P1)): production applied 034, so candidates.status defaults to 'DRAFT'.
\set ON_ERROR_STOP on
SET search_path = myschema, public;
ALTER TABLE candidates ALTER COLUMN status SET DEFAULT 'DRAFT';
COMMENT ON TYPE myschema.candidate_status IS 'Candidate publication status: DRAFT (not submitted), PENDING (under review), APPROVED/PUBLISHED (visible to public), HIDDEN (temporarily hidden), REJECTED (rejected by admin), WITHDRAWN (withdrawn by candidate), ARCHIVED (archived)';
