import type { BotConfig } from "./bot";
import type { BrokerPosition } from "./broker";

export type Fill = { symbol: string; side: "buy" | "sell"; quantity: number; price: number };

/** Share counts this close are the same: orders are rounded to a millionth of a share. */
const SAME_SHARES = 1e-4;

/**
 * What the sales made against the average price paid, from fills in the order they were sent.
 * Null once more shares are sold than were bought, as after a stock split: the cost of those is
 * not known, and a total that quietly leaves them out would be wrong.
 */
export function realizedProfit(fills: Fill[]): { realized: number | null; holding: boolean } {
  const held = new Map<string, { shares: number; cost: number }>();
  let realized: number | null = 0;
  for (const f of fills) {
    const own = held.get(f.symbol) ?? { shares: 0, cost: 0 };
    if (f.side === "buy") {
      held.set(f.symbol, { shares: own.shares + f.quantity, cost: own.cost + f.quantity * f.price });
      continue;
    }
    const left = own.shares - f.quantity;
    const close = own.shares * SAME_SHARES;
    if (!own.shares || left < -close) {
      realized = null;
      held.delete(f.symbol);
      continue;
    }
    const cost = left > close ? own.cost * (f.quantity / own.shares) : own.cost;
    if (realized != null) realized += f.quantity * f.price - cost;
    if (left > close) held.set(f.symbol, { shares: left, cost: own.cost - cost });
    else held.delete(f.symbol);
  }
  return { realized, holding: held.size > 0 };
}

/** The gain on what is still held, against what was paid for it. Null when a price is missing. */
export function unrealizedGain(positions: BrokerPosition[]): { usd: number; pct: number } | null {
  let cost = 0;
  let value = 0;
  for (const p of positions) {
    if (p.current_price == null) return null;
    cost += p.quantity * p.avg_entry_price;
    value += p.quantity * p.current_price;
  }
  return { usd: value - cost, pct: cost > 0 ? (value / cost - 1) * 100 : 0 };
}

/** So adding up many fills does not show a stray "−$0.00". */
const cents = (v: number | null) => (v == null ? null : Math.round(v * 100) / 100);

/** Kept apart, because a gain on stocks still held is not a profit until they are sold. */
export async function getGains(db: D1Database, config: BotConfig, positions: BrokerPosition[] | null) {
  if (!config.run_broker || config.run_started_at == null || config.run_capital == null) return null;
  // Every order counts, not only the bot's: a run starts with an empty account. A cancelled order
  // can still have filled in part.
  const fills = await db
    .prepare(
      `SELECT symbol, side, filled_quantity AS quantity, filled_price AS price FROM trade_orders
       WHERE user_id = ? AND broker = ? AND created_at >= ? AND filled_quantity > 0 AND filled_price IS NOT NULL
       ORDER BY created_at, rowid`,
    )
    .bind(config.user_id, config.run_broker, config.run_started_at)
    .all<Fill>();
  const { realized, holding } = realizedProfit(fills.results);
  // Without the broker's prices the gain is not known, unless everything has been sold.
  const open = positions ? unrealizedGain(positions) : holding ? null : { usd: 0, pct: 0 };
  return { unrealized: cents(open?.usd ?? null), unrealized_pct: open?.pct ?? null, realized: cents(realized) };
}
