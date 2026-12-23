import type { BotConfig } from "./bot";
import type { BrokerPosition } from "./broker";
import { followTrades, runFills } from "./results";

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
  // The same trades as on the Home page. A total that leaves one out would be wrong, so then there is none.
  const { trades, left_out, holding } = followTrades(await runFills(db, config));
  const realized = left_out ? null : trades.reduce((t, x) => t + x.profit, 0);
  // Without the broker's prices the gain is not known, unless everything has been sold.
  const open = positions ? unrealizedGain(positions) : holding ? null : { usd: 0, pct: 0 };
  return { unrealized: cents(open?.usd ?? null), unrealized_pct: open?.pct ?? null, realized: cents(realized) };
}
