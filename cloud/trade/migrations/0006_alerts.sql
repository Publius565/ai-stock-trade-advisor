-- Failure alerts: when the checks started failing, and when the owner was told.

ALTER TABLE trade_bot_config ADD COLUMN failing_since INTEGER;
ALTER TABLE trade_bot_config ADD COLUMN alerted_at INTEGER;
