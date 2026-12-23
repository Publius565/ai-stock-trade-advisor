-- One email when a monthly change is finished.

ALTER TABLE strategy_changes ADD COLUMN emailed_at INTEGER;
