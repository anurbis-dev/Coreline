-- Cancelling a regenerate job (ADR-0072 amendment "cancel"): items that were still waiting are cancelled and their files
-- go back to the state they had before the job marked them processing. Additive: existing items have no saved state
-- and go back to "ready" (their renditions were never replaced while they waited).

ALTER TABLE file_job_items DROP CONSTRAINT file_job_items_state_check;
ALTER TABLE file_job_items ADD CONSTRAINT file_job_items_state_check CHECK (state IN ('queued', 'done', 'failed', 'cancelled'));
ALTER TABLE file_job_items ADD COLUMN prev_status text;
ALTER TABLE file_job_items ADD COLUMN prev_error text;

ALTER TABLE file_jobs ADD COLUMN cancelled_at timestamptz;
ALTER TABLE file_jobs ADD COLUMN cancelled_by bigint REFERENCES users (id) ON DELETE SET NULL;
