import type { Env } from "../types";
import { brokerName } from "./broker";
import { createMarket, nextMonth, type Market } from "./market";
import { addDays, easternTime } from "./session";

/**
 * The monthly list: the 100 US stocks with the most dollars traded last month, with the
 * two numbers the strategy needs. These settings are the ones used in the test on past
 * prices, so changing one makes that test no longer apply.
 */
export const LIST_SIZE = 100;
const MOMENTUM_DAYS = 252;
const MOMENTUM_SKIP_DAYS = 21;
const AVERAGE_DAYS = 200;
/** Enough of the most traded to fill the list once new listings are dropped. */
const CANDIDATES = 160;
const YARDSTICK = "SPY";

const BUILDING_SECONDS = 20 * 60;
const RETRY_SECONDS = 30 * 60;

export type ListItem = {
  rank: number;
  symbol: string;
  name: string;
  fractionable: boolean;
  dollars_traded: number;
  close: number;
  average_200: number;
  momentum: number;
  /** 1 is the strongest over the past year, leaving out the latest month. */
  momentum_rank: number;
};
export type StockList = { as_of: string; last_day: string; items: ListItem[] };

/** Alpaca does not mark funds, so go by name. Leveraged and inverse products are funds too. */
const FUND =
  /\b(ETF|ETFs|ETN|ETNs|ETP|Funds?|iShares|SPDR|ProShares|Invesco|Vanguard|Direxion|VelocityShares|iPath|WisdomTree|Index|Select Sector|Daily|[23]X|-1X|Ultra|GraniteShares|Grayscale|VanEck|Global X|ARK|YieldMax|Roundhill|Defiance|Tradr|T-REX|Leverage Shares)\b/i;
export const isFund = (name: string) => !name.trim() || FUND.test(name);

/** The last calendar month that is over, in Eastern Time. */
export function lastFullMonth(now: Date): string {
  return addDays(`${easternTime(now).date.slice(0, 7)}-01`, -1).slice(0, 7);
}

/** Works out the list from past prices. Touches no database and places no orders. */
export async function rankStocks(market: Market, month: string): Promise<StockList> {
  const stocks = (await market.getStocks()).filter((s) => !isFund(s.name));
  const dollars = await market.getDollarsTraded(stocks.map((s) => s.symbol), month);
  const candidates = stocks
    .filter((s) => (dollars[s.symbol] ?? 0) > 0)
    .sort((a, b) => dollars[b.symbol]! - dollars[a.symbol]!)
    .slice(0, CANDIDATES);
  const end = addDays(nextMonth(month), -1);
  // 252 trading days is a little over a year; the margin covers holidays.
  const closes = await market.getCloses([YARDSTICK, ...candidates.map((s) => s.symbol)], addDays(end, -400), end, "all");
  const lastDay = closes[YARDSTICK]?.at(-1)?.date;
  if (!lastDay?.startsWith(month)) throw new Error(`No ${YARDSTICK} prices for ${month}`);

  const items: ListItem[] = [];
  for (const stock of candidates) {
    if (items.length === LIST_SIZE) break;
    const c = closes[stock.symbol] ?? [];
    // Needs a full year of prices, and must still have been trading on the last day.
    if (c.length <= MOMENTUM_DAYS || c.at(-1)!.date !== lastDay) continue;
    const ago = (days: number) => c[c.length - 1 - days]!.close;
    items.push({
      ...stock,
      rank: items.length + 1,
      dollars_traded: dollars[stock.symbol]!,
      close: ago(0),
      average_200: c.slice(-AVERAGE_DAYS).reduce((t, x) => t + x.close, 0) / AVERAGE_DAYS,
      momentum: ago(MOMENTUM_SKIP_DAYS) / ago(MOMENTUM_DAYS) - 1,
      momentum_rank: 0,
    });
  }
  if (items.length < LIST_SIZE) throw new Error(`Only ${items.length} stocks had a full year of prices`);
  [...items].sort((a, b) => b.momentum - a.momentum).forEach((x, i) => (x.momentum_rank = i + 1));
  return { as_of: month, last_day: lastDay, items };
}

/** Builds last month's list if it is missing. Safe to call often. */
export async function ensureStockList(env: Env, now: Date, market: Market = createMarket(env)): Promise<string> {
  const db = env.DB;
  const month = lastFullMonth(now);
  const wall = Math.floor(Date.now() / 1000);
  const claim = await db
    .prepare(
      `INSERT INTO stock_lists (broker, as_of, status, updated_at) VALUES (?, ?, 'building', ?)
       ON CONFLICT (broker, as_of) DO UPDATE SET status = 'building', updated_at = excluded.updated_at, error = NULL
       WHERE (stock_lists.status = 'failed' AND stock_lists.updated_at <= ?)
          OR (stock_lists.status = 'building' AND stock_lists.updated_at <= ?)`,
    )
    .bind(market.name, month, wall, wall - RETRY_SECONDS, wall - BUILDING_SECONDS)
    .run();
  if (!claim.meta.changes) return "nothing to do";

  try {
    const list = await rankStocks(market, month);
    await db.batch([
      db.prepare(`DELETE FROM stock_list_items WHERE broker = ? AND as_of = ?`).bind(market.name, month),
      ...list.items.map((x) =>
        db
          .prepare(
            `INSERT INTO stock_list_items (broker, as_of, rank, symbol, name, fractionable, dollars_traded,
               close, average_200, momentum, momentum_rank) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            market.name, month, x.rank, x.symbol, x.name, x.fractionable ? 1 : 0, x.dollars_traded,
            x.close, x.average_200, x.momentum, x.momentum_rank,
          ),
      ),
      db
        .prepare(`UPDATE stock_lists SET status = 'ready', last_day = ?, updated_at = ? WHERE broker = ? AND as_of = ?`)
        .bind(list.last_day, wall, market.name, month),
    ]);
    return `built ${month}`;
  } catch (e) {
    const message = (e instanceof Error ? e.message : String(e)).slice(0, 300);
    await db
      .prepare(`UPDATE stock_lists SET status = 'failed', error = ?, updated_at = ? WHERE broker = ? AND as_of = ?`)
      .bind(message, wall, market.name, month)
      .run();
    return `failed: ${message}`;
  }
}

/** The newest finished list, or null. */
export async function latestStockList(db: D1Database, broker: string): Promise<StockList | null> {
  const head = await db
    .prepare(`SELECT as_of, last_day FROM stock_lists WHERE broker = ? AND status = 'ready' ORDER BY as_of DESC LIMIT 1`)
    .bind(broker)
    .first<{ as_of: string; last_day: string }>();
  if (!head) return null;
  const rows = await db
    .prepare(
      `SELECT rank, symbol, name, fractionable, dollars_traded, close, average_200, momentum, momentum_rank
       FROM stock_list_items WHERE broker = ? AND as_of = ? ORDER BY rank`,
    )
    .bind(broker, head.as_of)
    .all<Omit<ListItem, "fractionable"> & { fractionable: number }>();
  return { ...head, items: rows.results.map((x) => ({ ...x, fractionable: x.fractionable === 1 })) };
}

export async function getResearch(env: Env) {
  const broker = brokerName(env);
  const [list, newest] = await Promise.all([
    latestStockList(env.DB, broker),
    env.DB.prepare(`SELECT as_of, status, error FROM stock_lists WHERE broker = ? ORDER BY as_of DESC LIMIT 1`)
      .bind(broker)
      .first<{ as_of: string; status: string; error: string | null }>(),
  ]);
  return { simulated: broker === "mock", list, newest };
}
