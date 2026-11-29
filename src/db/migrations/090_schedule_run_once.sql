-- A schedule can run a Flow once, at a chosen time (run_at), instead of on a repeat (cron).
-- After it fires it is turned off with disabled_reason 'ran_once'.
-- Removing a schedule keeps its row (removed_at), so runs it started still say they came from a schedule.
ALTER TABLE schedules ALTER COLUMN cron DROP NOT NULL;
ALTER TABLE schedules ADD COLUMN run_at timestamptz;
ALTER TABLE schedules ADD COLUMN removed_at timestamptz;
ALTER TABLE schedules ADD CONSTRAINT schedules_cron_or_run_at CHECK ((cron IS NULL) <> (run_at IS NULL));
