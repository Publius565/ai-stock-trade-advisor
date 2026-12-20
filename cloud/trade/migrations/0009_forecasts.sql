-- News and Claude's weekly forecasts. On trial: nothing here affects a trade.

CREATE TABLE IF NOT EXISTS research_news (
  article_id INTEGER NOT NULL,
  symbol TEXT NOT NULL,
  published_at INTEGER NOT NULL,
  headline TEXT NOT NULL,
  summary TEXT NOT NULL,
  tone TEXT CHECK (tone IN ('good', 'bad', 'neutral')),
  importance INTEGER CHECK (importance BETWEEN 1 AND 3),
  PRIMARY KEY (article_id, symbol)
);
CREATE INDEX IF NOT EXISTS idx_news_published ON research_news(published_at);

CREATE TABLE IF NOT EXISTS research_forecasts (
  made_day TEXT NOT NULL,
  symbol TEXT NOT NULL,
  -- How likely the stock is to do better than the middle of the list over the next week.
  beat_pct INTEGER NOT NULL CHECK (beat_pct BETWEEN 0 AND 100),
  reason TEXT NOT NULL,
  result_day TEXT,
  result_pct REAL,
  middle_pct REAL,
  PRIMARY KEY (made_day, symbol)
);

-- Calls to Claude other than the daily review, so one spending limit covers both.
CREATE TABLE IF NOT EXISTS claude_calls (
  id TEXT PRIMARY KEY NOT NULL,
  purpose TEXT NOT NULL,
  subject TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'done', 'failed')),
  cost_usd REAL NOT NULL,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_claude_calls ON claude_calls(created_at, cost_usd);
