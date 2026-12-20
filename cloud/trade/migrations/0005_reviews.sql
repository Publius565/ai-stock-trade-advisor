-- Daily review written by Claude. Each row is one call, kept even when it fails,
-- because the rows are also the record of what has been spent this month.

CREATE TABLE IF NOT EXISTS trade_reviews (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  broker TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  period_start INTEGER NOT NULL,
  period_end INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'done', 'failed')),
  model TEXT NOT NULL,
  cost_usd REAL NOT NULL,
  figures_json TEXT,
  review_json TEXT,
  error TEXT,
  emailed_at INTEGER,
  email_error TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_reviews_user ON trade_reviews(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_reviews_spend ON trade_reviews(created_at, cost_usd);
