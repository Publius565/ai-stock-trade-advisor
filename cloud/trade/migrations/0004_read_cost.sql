-- Keep the reads behind the Bot page and each check flat as history grows.
-- Newest decisions, newest trades only, and today's orders were each reading the
-- whole table (and sorting it) because no index matched them.

CREATE INDEX IF NOT EXISTS idx_decisions_newest ON trade_decisions(user_id, id);
CREATE INDEX IF NOT EXISTS idx_decisions_trades ON trade_decisions(user_id, id) WHERE action IN ('buy', 'sell');
CREATE INDEX IF NOT EXISTS idx_orders_created ON trade_orders(user_id, broker, created_at);
