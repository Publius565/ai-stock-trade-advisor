import type { Env } from "../types";
import { getConfig, type BotConfig } from "./bot";
import { brokerName, createBroker } from "./broker";
import { getForecastDays } from "./forecast";
import { easternTime } from "./session";

export type BotFill = {
  symbol: string;
  side: "buy" | "sell";
  quantity: number;
  price: number;
  at: number; // unix seconds
};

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
 * Profit on every sale, from fills in time order. A sale sent as several orders on one day
 * counts once, so retries do not add wins or losses. Selling more than was bought means the
 * cost is not known, after a stock split for example, so that sale is left out.
 */
export function closedTrades(fills: BotFill[]): ClosedTrade[] {
  const held = new Map<string, { quantity: number; paid: number }>();
  const trades = new Map<string, ClosedTrade>();
  for (const f of fills) {
    const h = held.get(f.symbol) ?? { quantity: 0, paid: 0 };
    held.set(f.symbol, h);
    if (f.side === "buy") {
      h.paid = (h.quantity * h.paid + f.quantity * f.price) / (h.quantity + f.quantity);
      h.quantity += f.quantity;
      continue;
    }
    if (f.quantity > h.quantity + 1e-4) {
      held.delete(f.symbol);
      continue;
    }
    const { quantity } = f;
    h.quantity = Math.max(0, h.quantity - quantity);
    const day = easternTime(new Date(f.at * 1000)).date;
    const t = trades.get(`${day} ${f.symbol}`) ?? { day, symbol: f.symbol, quantity: 0, paid: 0, sold: 0, profit: 0 };
    const total = t.quantity + quantity;
    trades.set(`${day} ${f.symbol}`, {
      ...t,
      quantity: total,
      paid: (t.paid * t.quantity + h.paid * quantity) / total,
      sold: (t.sold * t.quantity + f.price * quantity) / total,
      profit: t.profit + quantity * (f.price - h.paid),
    });
  }
  return [...trades.values()];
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
    // A cancelled order can still have sold part of what it asked for.
    env.DB
      .prepare(
        `SELECT symbol, side, filled_quantity AS quantity, filled_price AS price, COALESCE(filled_at, created_at) AS at
         FROM trade_orders
         WHERE user_id = ? AND broker = ? AND created_at >= ? AND source = 'bot'
           AND filled_quantity > 0 AND filled_price IS NOT NULL
         ORDER BY at, rowid`,
      )
      .bind(userId, config.run_broker, config.run_started_at)
      .all<BotFill>(),
    getHoldings(env, config, now),
    getForecastDays(env.DB, started),
  ]);
  return {
    run: { started_day: started, capital: config.run_capital, simulated: config.run_broker === "mock" },
    days: days.results,
    trades: closedTrades(fills.results),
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
