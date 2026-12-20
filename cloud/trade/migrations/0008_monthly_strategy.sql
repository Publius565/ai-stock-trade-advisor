-- The monthly strategy replaces the 5-minute "dip and recover" rule.

ALTER TABLE trade_bot_config ADD COLUMN run_risk TEXT;
ALTER TABLE trade_bot_config ADD COLUMN run_max_position_pct REAL;
ALTER TABLE trade_bot_config ADD COLUMN run_capital REAL;
ALTER TABLE trade_bot_config ADD COLUMN run_start_equity REAL;
ALTER TABLE trade_bot_config ADD COLUMN run_start_spy REAL;
ALTER TABLE trade_bot_config ADD COLUMN selling_out INTEGER NOT NULL DEFAULT 0;

-- A run of the earlier strategy must not carry on under this one.
UPDATE trade_bot_config SET enabled = 0;

-- One row each time the portfolio is changed: what it should hold, and how far it got.
CREATE TABLE IF NOT EXISTS strategy_changes (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  broker TEXT NOT NULL,
  run_started_at INTEGER NOT NULL,
  as_of TEXT NOT NULL,
  trade_day TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  finished_at INTEGER,
  status TEXT NOT NULL CHECK (status IN ('selling', 'buying', 'done')),
  plan_json TEXT NOT NULL,
  note TEXT,
  UNIQUE (user_id, broker, run_started_at, as_of),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- The scorecard's history: one row per trading day, after the close.
CREATE TABLE IF NOT EXISTS strategy_days (
  user_id TEXT NOT NULL,
  broker TEXT NOT NULL,
  run_started_at INTEGER NOT NULL,
  day TEXT NOT NULL,
  at INTEGER NOT NULL,
  value REAL NOT NULL,
  spy_pct REAL,
  list_pct REAL,
  peak REAL NOT NULL,
  max_drawdown_pct REAL NOT NULL,
  holdings INTEGER NOT NULL,
  PRIMARY KEY (user_id, broker, run_started_at, day),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
