-- The stocks the strategy chooses from: the most traded ones, ranked again every month.

CREATE TABLE IF NOT EXISTS stock_lists (
  broker TEXT NOT NULL,
  as_of TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('building', 'ready', 'failed')),
  last_day TEXT,
  updated_at INTEGER NOT NULL,
  error TEXT,
  PRIMARY KEY (broker, as_of)
);

CREATE TABLE IF NOT EXISTS stock_list_items (
  broker TEXT NOT NULL,
  as_of TEXT NOT NULL,
  rank INTEGER NOT NULL,
  symbol TEXT NOT NULL,
  name TEXT NOT NULL,
  fractionable INTEGER NOT NULL,
  dollars_traded REAL NOT NULL,
  close REAL NOT NULL,
  average_200 REAL NOT NULL,
  momentum REAL NOT NULL,
  momentum_rank INTEGER NOT NULL,
  PRIMARY KEY (broker, as_of, symbol)
);
