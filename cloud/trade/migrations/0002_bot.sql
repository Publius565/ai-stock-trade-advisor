-- Unattended paper-trading loop: order details, bot settings, decision log, equity history.

ALTER TABLE trade_orders ADD COLUMN source TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE trade_orders ADD COLUMN session TEXT;
ALTER TABLE trade_orders ADD COLUMN filled_quantity REAL NOT NULL DEFAULT 0;
ALTER TABLE trade_orders ADD COLUMN bid REAL;
ALTER TABLE trade_orders ADD COLUMN ask REAL;
ALTER TABLE trade_orders ADD COLUMN client_order_id TEXT;
ALTER TABLE trade_orders ADD COLUMN message TEXT;

UPDATE trade_orders SET filled_quantity = quantity WHERE status = 'filled';

CREATE TABLE IF NOT EXISTS trade_bot_config (
  user_id TEXT PRIMARY KEY NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  symbols_json TEXT NOT NULL,
  max_position_usd REAL NOT NULL,
  max_open_positions INTEGER NOT NULL,
  max_orders_per_day INTEGER NOT NULL,
  pass_mark_pct REAL,
  run_broker TEXT,
  run_started_at INTEGER,
  locked_until INTEGER NOT NULL DEFAULT 0,
  last_tick_at INTEGER,
  last_session TEXT,
  last_error TEXT,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS trade_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  broker TEXT NOT NULL,
  decided_at INTEGER NOT NULL,
  session TEXT NOT NULL,
  symbol TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('buy', 'sell', 'hold', 'skip')),
  reason TEXT NOT NULL,
  bid REAL,
  ask REAL,
  mid REAL,
  average REAL,
  order_id TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS trade_bot_equity (
  user_id TEXT NOT NULL,
  broker TEXT NOT NULL,
  at INTEGER NOT NULL,
  session TEXT NOT NULL,
  net_pnl REAL NOT NULL,
  benchmark_price REAL,
  PRIMARY KEY (user_id, broker, at),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_decisions_lookup ON trade_decisions(user_id, broker, decided_at);
CREATE INDEX IF NOT EXISTS idx_orders_open ON trade_orders(user_id, broker, status);
