import type { Env } from "../types";
import { getConfig, type BotConfig } from "./bot";
import { brokerName, createBroker } from "./broker";
import { getForecastDays } from "./forecast";
import { easternTime } from "./session";

export type Fill = {
  symbol: string;
  side: "buy" | "sell";
  quantity: number;
  price: number;
  /** For sales: shares and average cost at the broker just before. Null on orders from before these were saved. */
  held_before: number | null;
  cost_before: number | null;
  at: number; // unix seconds
};

/** Share counts this close are the same: orders are rounded to a millionth of a share. */
const SAME_SHARES = 1e-4;

/** One stock sold on one day, against the average price paid for it. */
export type ClosedTrade = {
  day: string;
  symbol: string;
  quantity: number;
  paid: number;
  sold: number;
  profit: number;
};

/**
 * Profit on the bot's sales, against the average price paid. Fills come in the order they were
 * sent. A sale sent as several orders on one day counts once, so retries do not add wins or losses.
 *
 * The cost is added up from the bot's own purchases while the broker holds the same number of
 * shares. When it does not, something else changed the holding, such as a stock split or a trade
 * by hand, and the broker's average cost is used. It is not used every time, because the broker
 * works it out differently after a partial sale and the profits would not add up.
 * So a split that follows a partial sale can still leave a profit somewhat off.
 * A sale whose cost is not known is left out of the trades and counted, so a page can say so.
 */
export function followTrades(fills: Fill[]): { trades: ClosedTrade[]; left_out: number; holding: boolean } {
  let left_out = 0;
  const held = new Map<string, { shares: number; paid: number }>();
  const trades = new Map<string, ClosedTrade>();
  for (const f of fills) {
    const own = held.get(f.symbol) ?? { shares: 0, paid: 0 };
    if (f.side === "buy") {
      const shares = own.shares + f.quantity;
      held.set(f.symbol, { shares, paid: (own.shares * own.paid + f.quantity * f.price) / shares });
      continue;
    }
    const shares = f.held_before ?? own.shares;
    const paid = Math.abs(own.shares - shares) <= shares * SAME_SHARES ? own.paid : f.cost_before;
    const left = shares - f.quantity;
    if (!paid || left < -shares * SAME_SHARES) {
      held.delete(f.symbol);
      left_out += 1;
      continue;
    }
    if (left > shares * SAME_SHARES) held.set(f.symbol, { shares: left, paid });
    else held.delete(f.symbol);

    const day = easternTime(new Date(f.at * 1000)).date;
    const key = `${day} ${f.symbol}`;
    const t = trades.get(key) ?? { day, symbol: f.symbol, quantity: 0, paid: 0, sold: 0, profit: 0 };
    const quantity = t.quantity + f.quantity;
    trades.set(key, {
      ...t,
      quantity,
      paid: (t.paid * t.quantity + paid * f.quantity) / quantity,
      sold: (t.sold * t.quantity + f.price * f.quantity) / quantity,
      profit: t.profit + f.quantity * (f.price - paid),
    });
  }
  return { trades: [...trades.values()].sort((a, b) => a.day.localeCompare(b.day)), left_out, holding: held.size > 0 };
}

/**
 * What the bot bought and sold in its current run. A cancelled order can still have filled in
 * part. In the order they were sent, because a fill can be recorded late.
 */
export async function runFills(db: D1Database, config: BotConfig): Promise<Fill[]> {
  const rows = await db
    .prepare(
      `SELECT symbol, side, filled_quantity AS quantity, filled_price AS price, held_before, cost_before,
              COALESCE(filled_at, created_at) AS at
       FROM trade_orders
       WHERE user_id = ? AND broker = ? AND created_at >= ? AND source = 'bot'
         AND filled_quantity > 0 AND filled_price IS NOT NULL
       ORDER BY created_at, rowid`,
    )
    .bind(config.user_id, config.run_broker, config.run_started_at)
    .all<Fill>();
  return rows.results;
}

/** Everything the Home page charts, for the current run. The page picks the time period. */
export async function getResults(env: Env, userId: string, now: Date) {
  const config = await getConfig(env.DB, userId);
  if (!config.run_broker || config.run_started_at == null || config.run_capital == null) return { run: null };
  const started = easternTime(new Date(config.run_started_at * 1000)).date;
  const [days, fills, holdings, forecasts] = await Promise.all([
    env.DB
      .prepare(
        `SELECT day, value, spy_pct, list_pct FROM strategy_days
         WHERE user_id = ? AND broker = ? AND run_started_at = ? ORDER BY day`,
      )
      .bind(userId, config.run_broker, config.run_started_at)
      .all<{ day: string; value: number; spy_pct: number | null; list_pct: number | null }>(),
    runFills(env.DB, config),
    getHoldings(env, config, now),
    getForecastDays(env.DB, started),
  ]);
  const { trades, left_out } = followTrades(fills);
  return {
    run: { started_day: started, capital: config.run_capital, simulated: config.run_broker === "mock" },
    days: days.results,
    trades,
    sales_left_out: left_out,
    holdings,
    forecasts,
  };
}

/** What is held now, or null when the broker cannot say: an old copy would look current. */
async function getHoldings(env: Env, config: BotConfig, now: Date) {
  try {
    if (config.run_broker !== brokerName(env)) return null;
    const positions = await (await createBroker(env, config.user_id, now)).getPositions();
    return positions
      .filter((p) => p.quantity > 0)
      .map((p) => ({ symbol: p.symbol, quantity: p.quantity, paid: p.avg_entry_price, price: p.current_price }));
  } catch (e) {
    console.error(JSON.stringify({ event: "results_holdings", message: e instanceof Error ? e.message : String(e) }));
    return null;
  }
}
