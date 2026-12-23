-- What the broker held just before the bot sold some: how many shares, and their average cost.
-- They show when a stock split, or a trade by hand, changed the holding without the bot.

ALTER TABLE trade_orders ADD COLUMN held_before REAL;
ALTER TABLE trade_orders ADD COLUMN cost_before REAL;
