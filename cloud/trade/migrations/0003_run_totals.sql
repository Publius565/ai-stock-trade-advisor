-- Running high and drawdown, so the scorecard does not re-read the whole history.

ALTER TABLE trade_bot_equity ADD COLUMN peak_pnl REAL NOT NULL DEFAULT 0;
ALTER TABLE trade_bot_equity ADD COLUMN max_drawdown REAL NOT NULL DEFAULT 0;
