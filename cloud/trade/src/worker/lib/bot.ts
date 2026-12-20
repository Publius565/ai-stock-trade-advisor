import type { Env } from "../types";
import { createBroker, tradedSessions, type Broker } from "./broker";
import { orderProblem, roundPrice, submitOrder, syncOrders, syncPositions } from "./orders";
import { nextDrawdown, scoreFills, type FillRow } from "./scorecard";
import { addDays, classifySession, easternTime, type Session, type SessionInfo } from "./session";
import { evaluate, RULES, type Signal } from "./strategy";

/** The index fund the bot is compared with. Always sampled, like any other symbol. */
export const BENCHMARK = "SPY";
export const DEFAULT_SYMBOLS = [
  BENCHMARK, "QQQ", "IWM", "AAPL", "MSFT", "NVDA", "AMZN", "GOOGL", "META", "TSLA",
];
/**
 * Share of the daily order limit for opening positions, split evenly between the
 * sessions traded; the rest is for exits. The trading day starts at 8 PM, so without
 * this the overnight session could use up every order and nothing could be compared.
 */
const ENTRY_SHARE = 1 / 2;
/** Keeps one tick inside the free Workers plan's 50 outgoing requests. */
export const MAX_SYMBOLS = 12;
/** Keeps one tick inside D1's free limit of 50 queries. The rest go out on the next tick. */
const MAX_ORDERS_PER_TICK = 8;
/** The planned length of a run. The bot then sells what it holds and turns itself off. */
const RUN_SECONDS = 6 * 7 * 86400;
const LOCK_SECONDS = 240;
const STALE_ORDER_SECONDS = 8 * 60;

export type BotConfig = {
  user_id: string;
  enabled: number;
  symbols: string[];
  max_position_usd: number;
  max_open_positions: number;
  max_orders_per_day: number;
  pass_mark_pct: number | null;
  run_broker: string | null;
  run_started_at: number | null;
  last_tick_at: number | null;
  last_session: string | null;
  last_error: string | null;
};

export async function getConfig(db: D1Database, userId: string): Promise<BotConfig> {
  await db
    .prepare(
      `INSERT OR IGNORE INTO trade_bot_config
         (user_id, symbols_json, max_position_usd, max_open_positions, max_orders_per_day)
       VALUES (?, ?, 2000, 5, 80)`,
    )
    .bind(userId, JSON.stringify(DEFAULT_SYMBOLS))
    .run();
  const { symbols_json, ...row } = (await db
    .prepare(
      `SELECT user_id, enabled, symbols_json, max_position_usd, max_open_positions,
              max_orders_per_day, pass_mark_pct, run_broker, run_started_at,
              last_tick_at, last_session, last_error
       FROM trade_bot_config WHERE user_id = ?`,
    )
    .bind(userId)
    .first<Omit<BotConfig, "symbols"> & { symbols_json: string }>())!;
  return { ...row, symbols: JSON.parse(symbols_json) as string[] };
}

export async function currentSession(broker: Broker, now: Date, traded?: Session[]): Promise<SessionInfo> {
  const { date } = easternTime(now);
  return classifySession(now, await broker.getCalendar(date, addDays(date, 1)), traded);
}

/** Cron entry point: one tick for every account that has used the bot. */
export async function runAllBots(env: Env, scheduledAt: Date): Promise<void> {
  const users = await env.DB.prepare(
    `SELECT c.user_id FROM trade_bot_config c
     JOIN app_memberships m ON m.user_id = c.user_id AND m.app_id = ?
     WHERE m.status = 'active' AND c.run_broker IS NOT NULL`,
  )
    .bind(env.APP_ID || "trade")
    .all<{ user_id: string }>();
  for (const { user_id } of users.results) {
    const result = await runTick(env, user_id, scheduledAt);
    console.log(JSON.stringify({ event: "bot_tick", ...result }));
  }
}

export type TickResult = {
  session: string | null;
  decisions: number;
  orders: number;
  note?: string;
  error?: string;
};

export async function runTick(env: Env, userId: string, at: Date): Promise<TickResult> {
  const db = env.DB;
  // Real quotes only make sense at the real time; a chosen time is for simulation.
  const now = env.ALPACA_API_KEY ? new Date() : at;
  const nowSec = Math.floor(now.getTime() / 1000);

  // Wall clock, so a simulated time cannot jam the lock.
  const wall = Math.floor(Date.now() / 1000);
  const lock = await db
    .prepare(`UPDATE trade_bot_config SET locked_until = ? WHERE user_id = ? AND locked_until <= ?`)
    .bind(wall + LOCK_SECONDS, userId, wall)
    .run();
  if (!lock.meta.changes) {
    return { session: null, decisions: 0, orders: 0, note: "previous tick still running" };
  }

  let result: TickResult;
  try {
    result = await tick(env, userId, now, nowSec);
  } catch (e) {
    result = {
      session: null,
      decisions: 0,
      orders: 0,
      error: e instanceof Error ? e.message : String(e),
    };
  }
  await db
    .prepare(
      `UPDATE trade_bot_config
       SET locked_until = 0, last_tick_at = ?, last_session = COALESCE(?, last_session), last_error = ?,
           failing_since = CASE WHEN ? THEN COALESCE(failing_since, ?) END
       WHERE user_id = ?`,
    )
    .bind(nowSec, result.session, result.error ?? null, result.error ? 1 : 0, nowSec, userId)
    .run();
  return result;
}

async function tick(env: Env, userId: string, now: Date, nowSec: number): Promise<TickResult> {
  const db = env.DB;
  const config = await getConfig(db, userId);
  const broker = await createBroker(env, userId, now);
  if (broker.name !== config.run_broker) {
    throw new Error(
      `This run was started on "${config.run_broker}" but the broker is now "${broker.name}". Press Start to begin a new run.`,
    );
  }

  const traded = tradedSessions(env);
  const info = await currentSession(broker, now, traded);
  // Where there are no quotes to set a new price, an unfilled sale stays in the market:
  // it is the only way left to get out.
  const keepSales = config.enabled === 1 && !traded.includes(info.session);
  const problems = await syncOrders(db, broker, userId, nowSec, {
    buy: STALE_ORDER_SECONDS,
    sell: keepSales ? Infinity : STALE_ORDER_SECONDS,
  });
  const error = problems.length ? `Could not follow up some orders: ${problems.join("; ")}` : undefined;
  const positions = await syncPositions(db, broker, userId, nowSec);
  const inAccount = new Map(positions.map((p) => [p.symbol, p.quantity]));
  if (!config.enabled || info.session === "closed") {
    return {
      session: info.session,
      decisions: 0,
      orders: 0,
      note: config.enabled ? "market closed" : "stopped",
      error,
    };
  }

  const runStart = config.run_started_at ?? nowSec;
  const fills = await loadFills(db, userId, broker.name, runStart);
  const { openLots } = scoreFills(fills, {});
  const held = new Set(openLots.map((l) => l.symbol));
  const runOver = nowSec - runStart >= RUN_SECONDS;
  // Symbols still held are always managed, even if removed from the list.
  const symbols = [...new Set([BENCHMARK, ...config.symbols, ...held])];

  const [quotes, averages, openOrders, used] = await Promise.all([
    broker.getQuotes(symbols, info.session),
    loadAverages(db, userId, broker.name, Math.max(runStart, nowSec - RULES.averageWindowSeconds)),
    db
      .prepare(
        `SELECT symbol FROM trade_orders
         WHERE user_id = ? AND broker = ? AND status IN ('pending', 'submitted')`,
      )
      .bind(userId, broker.name)
      .all<{ symbol: string }>(),
    ordersToday(db, userId, broker.name, info, nowSec),
  ]);
  const waiting = new Set(openOrders.results.map((o) => o.symbol));
  const taken = new Set([...held, ...waiting]);

  const evaluated = symbols.map((symbol) => {
    const lots = openLots.filter((l) => l.symbol === symbol);
    const quantity = lots.reduce((t, l) => t + l.quantity, 0);
    const sells = fills.filter((f) => f.symbol === symbol && f.side === "sell");
    const signal = evaluate({
      now: nowSec,
      quote: quotes[symbol],
      average: averages[symbol]?.average ?? null,
      samples: averages[symbol]?.samples ?? 0,
      position: quantity
        ? {
            quantity,
            entryPrice: lots.reduce((t, l) => t + l.quantity * l.price, 0) / quantity,
            openedAt: Math.min(...lots.map((l) => l.at)),
          }
        : null,
      lastSellAt: sells.at(-1)?.at ?? null,
      closingSoon: info.closingSoon,
      runOver,
    });
    return { symbol, quantity, signal };
  });
  // Exits first: they free up room and must never lose out to a new entry.
  evaluated.sort((a, b) => Number(b.signal.action === "sell") - Number(a.signal.action === "sell"));

  const sessionEntries = Math.floor((config.max_orders_per_day * ENTRY_SHARE) / traded.length);
  let sent = 0;
  let entered = used.sessionBuys;
  const log: D1PreparedStatement[] = [];
  for (const { symbol, quantity, signal } of evaluated) {
    const quote = quotes[symbol];
    let final: Signal = signal;
    let orderId: string | null = null;
    const skip = (reason: string) => {
      final = { ...signal, action: "skip", reason: `${signal.action}: ${reason}` };
    };

    if ((signal.action === "buy" || signal.action === "sell") && quote) {
      const side = signal.action;
      const remaining = config.max_orders_per_day - used.total - sent;
      // Never sell more than the account holds: shares may have been sold by hand.
      const size =
        side === "sell"
          ? Math.min(quantity, Math.floor(inAccount.get(symbol) ?? 0))
          : Math.floor(config.max_position_usd / quote.ask);
      if (waiting.has(symbol)) skip("an order is already open");
      else if (side === "sell" && size < 1) skip("the account no longer holds these shares");
      else if (sent >= MAX_ORDERS_PER_TICK) skip("enough orders for one check, will try at the next");
      // The daily limit never blocks an exit: that could trap a losing position.
      else if (side === "buy" && remaining <= 0) skip("daily order limit reached");
      else if (side === "buy" && entered >= sessionEntries) skip("this session's share of the daily orders is used");
      // Keep one order in hand for every open position, so exits fit in the limit too.
      else if (side === "buy" && remaining <= taken.size + 1) skip("remaining daily orders are kept for exits");
      else if (side === "buy" && taken.size >= config.max_open_positions) skip("position limit reached");
      else if (size < 1) skip("one share costs more than the position limit");
      else if (!(await stillEnabled(db, userId))) skip("stopped");
      else {
        const problem = orderProblem(info.session, "limit") ?? (await assetProblem(broker, symbol, info));
        if (problem) skip(problem);
        else {
          const order = await submitOrder(db, broker, {
            userId,
            symbol,
            side,
            orderType: "limit",
            quantity: size,
            // Priced to fill at once: pay the ask, take the bid.
            limitPrice: roundPrice(side === "buy" ? quote.ask : quote.bid),
            session: info.session,
            source: "bot",
            quote,
            now: nowSec,
          });
          sent += 1;
          if (side === "buy") entered += 1;
          orderId = order.id;
          if (side === "buy" && order.status !== "rejected") taken.add(symbol);
          if (order.message) final = { ...signal, reason: `${signal.reason}; ${order.message}` };
        }
      }
    }

    log.push(
      db
        .prepare(
          `INSERT INTO trade_decisions
             (user_id, broker, decided_at, session, symbol, action, reason, bid, ask, mid, average, order_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          userId, broker.name, nowSec, info.session, symbol, final.action, final.reason,
          quote?.bid ?? null, quote?.ask ?? null, signal.mid,
          averages[symbol]?.average ?? null, orderId,
        ),
    );
  }
  await db.batch(log);

  if (sent) await syncPositions(db, broker, userId, nowSec);
  const latestFills = sent ? await loadFills(db, userId, broker.name, runStart) : fills;
  const after = await scoreRun(db, userId, broker.name, runStart, latestFills);
  const previous = await db
    .prepare(
      `SELECT peak_pnl, max_drawdown FROM trade_bot_equity
       WHERE user_id = ? AND broker = ? AND at >= ? AND at < ? ORDER BY at DESC LIMIT 1`,
    )
    .bind(userId, broker.name, runStart, nowSec)
    .first<{ peak_pnl: number; max_drawdown: number }>();
  const { peak_pnl, max_drawdown } = nextDrawdown(previous, after.total.net_pnl);
  await db
    .prepare(
      `INSERT OR REPLACE INTO trade_bot_equity
         (user_id, broker, at, session, net_pnl, benchmark_price, peak_pnl, max_drawdown)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      userId, broker.name, nowSec, info.session, after.total.net_pnl,
      evaluated.find((e) => e.symbol === BENCHMARK)?.signal.mid ?? null,
      peak_pnl, max_drawdown,
    )
    .run();

  // Off only once nothing is left to sell or follow up, so the last sale is always scored.
  // Shares sold by hand are gone from the account and must not keep the run open.
  const done =
    runOver && !sent && !waiting.size && !error && [...held].every((s) => (inAccount.get(s) ?? 0) < 1);
  if (done) {
    await db
      .prepare(`UPDATE trade_bot_config SET enabled = 0, updated_at = ? WHERE user_id = ? AND run_started_at = ?`)
      .bind(nowSec, userId, runStart)
      .run();
  }
  return {
    session: info.session,
    decisions: log.length,
    orders: sent,
    note: done ? "run finished" : undefined,
    error,
  };
}

async function stillEnabled(db: D1Database, userId: string): Promise<boolean> {
  const row = await db
    .prepare(`SELECT enabled FROM trade_bot_config WHERE user_id = ?`)
    .bind(userId)
    .first<{ enabled: number }>();
  return row?.enabled === 1;
}

async function assetProblem(broker: Broker, symbol: string, info: SessionInfo): Promise<string | null> {
  const asset = await broker.getAsset(symbol);
  if (!asset.tradable) return "not tradable";
  if (info.session !== "overnight") return null;
  if (!asset.overnight_tradable) return "not tradable overnight";
  if (asset.overnight_halted) return "halted overnight";
  return null;
}

/**
 * Orders for this trading day, counted from 8 PM ET the evening before. Ones that were
 * rejected, or cancelled without buying or selling anything, do not count.
 */
async function ordersToday(
  db: D1Database,
  userId: string,
  broker: string,
  { tradeDate, session }: SessionInfo,
  nowSec: number,
): Promise<{ total: number; sessionBuys: number }> {
  const { date, minutes } = easternTime(new Date(nowSec * 1000));
  const minutesIn = date === tradeDate ? minutes + 4 * 60 : minutes - 20 * 60;
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS total,
              COUNT(CASE WHEN side = 'buy' AND session = ? THEN 1 END) AS sessionBuys
       FROM trade_orders
       WHERE user_id = ? AND broker = ? AND source = 'bot' AND created_at >= ?
         AND (filled_quantity > 0 OR status IN ('pending', 'submitted'))`,
    )
    .bind(session, userId, broker, nowSec - (minutesIn + 1) * 60)
    .first<{ total: number; sessionBuys: number }>();
  return row!;
}

async function loadFills(db: D1Database, userId: string, broker: string, since: number): Promise<FillRow[]> {
  const rows = await db
    .prepare(
      `SELECT symbol, side, filled_quantity AS quantity, filled_price AS price,
              bid, ask, session, filled_at AS at
       FROM trade_orders
       WHERE user_id = ? AND broker = ? AND source = 'bot' AND created_at >= ?
         AND filled_quantity > 0 AND filled_price IS NOT NULL
       ORDER BY filled_at, rowid`,
    )
    .bind(userId, broker, since)
    .all<FillRow>();
  return rows.results;
}

async function loadAverages(
  db: D1Database,
  userId: string,
  broker: string,
  since: number,
): Promise<Record<string, { average: number; samples: number }>> {
  const rows = await db
    .prepare(
      `SELECT symbol, AVG(mid) AS average, COUNT(mid) AS samples
       FROM trade_decisions
       WHERE user_id = ? AND broker = ? AND decided_at >= ? AND mid IS NOT NULL
       GROUP BY symbol`,
    )
    .bind(userId, broker, since)
    .all<{ symbol: string; average: number; samples: number }>();
  return Object.fromEntries(rows.results.map((r) => [r.symbol, r]));
}

/**
 * Scores the run with open positions at their last usable mid price. Looks up only
 * the symbols held: reading the whole log on every tick would pass D1's free daily
 * read limit in the second week of a run.
 */
async function scoreRun(db: D1Database, userId: string, broker: string, since: number, fills: FillRow[]) {
  const held = [...new Set(scoreFills(fills, {}).openLots.map((l) => l.symbol))];
  if (!held.length) return scoreFills(fills, {});
  const rows = await db.batch<{ mid: number }>(
    held.map((symbol) =>
      db
        .prepare(
          `SELECT mid FROM trade_decisions
           WHERE user_id = ? AND broker = ? AND decided_at >= ? AND symbol = ? AND mid IS NOT NULL
           ORDER BY decided_at DESC LIMIT 1`,
        )
        .bind(userId, broker, since, symbol),
    ),
  );
  const marks: Record<string, number> = {};
  held.forEach((symbol, i) => {
    const mid = rows[i]?.results[0]?.mid;
    if (mid != null) marks[symbol] = mid;
  });
  return scoreFills(fills, marks);
}

/** The newest 100 decisions, or only the trades. Two statements so each matches its index. */
export async function recentDecisions(db: D1Database, userId: string, tradesOnly: boolean) {
  const rows = await db
    .prepare(
      `SELECT decided_at, session, symbol, action, reason, bid, ask, broker
       FROM trade_decisions
       WHERE user_id = ? ${tradesOnly ? "AND action IN ('buy', 'sell')" : ""}
       ORDER BY id DESC LIMIT 100`,
    )
    .bind(userId)
    .all();
  return rows.results;
}

export async function getScorecard(db: D1Database, config: BotConfig) {
  if (!config.run_broker || config.run_started_at == null) return null;
  const args = [config.user_id, config.run_broker, config.run_started_at] as const;
  const benchmark = (order: "ASC" | "DESC") =>
    db
      .prepare(
        `SELECT benchmark_price AS price FROM trade_bot_equity
         WHERE user_id = ? AND broker = ? AND at >= ? AND benchmark_price IS NOT NULL
         ORDER BY at ${order} LIMIT 1`,
      )
      .bind(...args)
      .first<{ price: number }>();
  const [fills, last, firstPrice, lastPrice] = await Promise.all([
    loadFills(db, ...args),
    db
      .prepare(
        `SELECT at, max_drawdown FROM trade_bot_equity
         WHERE user_id = ? AND broker = ? AND at >= ? ORDER BY at DESC LIMIT 1`,
      )
      .bind(...args)
      .first<{ at: number; max_drawdown: number }>(),
    benchmark("ASC"),
    benchmark("DESC"),
  ]);
  const { sessions, total, openLots } = await scoreRun(db, ...args, fills);
  const capital = config.max_position_usd * config.max_open_positions;
  const netPct = (total.net_pnl / capital) * 100;
  const benchmarkPct = firstPrice && lastPrice ? (lastPrice.price / firstPrice.price - 1) * 100 : null;
  return {
    started_at: config.run_started_at,
    last_at: last?.at ?? null,
    complete: last != null && last.at - config.run_started_at >= RUN_SECONDS,
    broker: config.run_broker,
    capital,
    fills: fills.length,
    open_positions: new Set(openLots.map((l) => l.symbol)).size,
    total,
    net_pct: netPct,
    benchmark_pct: benchmarkPct,
    max_drawdown: last?.max_drawdown ?? 0,
    sessions,
    pass_mark_pct: config.pass_mark_pct,
    // With no fixed pass mark, the run has to beat holding SPY.
    passing:
      config.pass_mark_pct != null
        ? netPct >= config.pass_mark_pct
        : benchmarkPct == null
          ? null
          : netPct > benchmarkPct,
  };
}

/**
 * Turns the bot on. Continues the current run, or begins a fresh one the first
 * time, after a broker change, or when asked to (only with no open positions).
 */
export async function startBot(
  env: Env,
  userId: string,
  now: Date,
  newRun: boolean,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const db = env.DB;
  const other = await db
    .prepare(`SELECT 1 FROM trade_bot_config WHERE enabled = 1 AND user_id <> ?`)
    .bind(userId)
    .first();
  if (other) return { ok: false, error: "Another user is already running the bot on this account" };

  const config = await getConfig(db, userId);
  const broker = await createBroker(env, userId, now);
  await broker.getAccount(); // fails here, not at 2 AM, if the keys are wrong
  const nowSec = Math.floor(now.getTime() / 1000);
  const changed = config.run_broker !== broker.name || config.run_started_at == null;

  const over = !changed && nowSec - config.run_started_at! >= RUN_SECONDS;
  if (over && !newRun) {
    // Resuming is still allowed while something is held, so the bot can sell it.
    const fills = await loadFills(db, userId, broker.name, config.run_started_at!);
    if (!scoreFills(fills, {}).openLots.length) {
      return { ok: false, error: "This run has finished. Start a new run instead" };
    }
  }
  if (newRun && !changed) {
    const fills = await loadFills(db, userId, broker.name, config.run_started_at!);
    const open = await db
      .prepare(
        `SELECT 1 FROM trade_orders
         WHERE user_id = ? AND broker = ? AND source = 'bot' AND status IN ('pending', 'submitted')`,
      )
      .bind(userId, broker.name)
      .first();
    if (open || scoreFills(fills, {}).openLots.length) {
      return { ok: false, error: "A new run needs every bot position and order closed first" };
    }
  }

  const startedAt = changed || newRun ? nowSec : config.run_started_at;
  await db
    .prepare(
      `UPDATE trade_bot_config
       SET enabled = 1, run_broker = ?, run_started_at = ?, last_error = NULL, failing_since = NULL, updated_at = ?
       WHERE user_id = ?`,
    )
    .bind(broker.name, startedAt, nowSec, userId)
    .run();
  return { ok: true };
}

/** Kill switch: no new orders from here on, and open bot orders are cancelled. */
export async function stopBot(env: Env, userId: string, now: Date): Promise<void> {
  const nowSec = Math.floor(now.getTime() / 1000);
  await env.DB.prepare(`UPDATE trade_bot_config SET enabled = 0, updated_at = ? WHERE user_id = ?`)
    .bind(nowSec, userId)
    .run();
  const broker = await createBroker(env, userId, now);
  const problems = await syncOrders(env.DB, broker, userId, nowSec, { buy: 0, sell: 0 });
  if (problems.length) {
    throw new Error(`The bot is stopped, but some open orders could not be cancelled: ${problems.join("; ")}`);
  }
}

export function parseSettings(body: Record<string, unknown>): Pick<
  BotConfig,
  "symbols" | "max_position_usd" | "max_open_positions" | "max_orders_per_day" | "pass_mark_pct"
> | string {
  const symbols = Array.isArray(body.symbols)
    ? [...new Set(body.symbols.map((s) => String(s).trim().toUpperCase()).filter(Boolean))]
    : [];
  if (!symbols.length || symbols.length > MAX_SYMBOLS) return `Enter 1 to ${MAX_SYMBOLS} symbols`;
  if (!symbols.every((s) => /^[A-Z]{1,5}(\.[A-Z])?$/.test(s))) return "Symbols must be US stock tickers";
  const within = (v: unknown, min: number, max: number, whole: boolean) =>
    typeof v === "number" && v >= min && v <= max && (!whole || Number.isInteger(v));
  if (!within(body.max_position_usd, 1, 20_000, false)) return "Position size must be $1 to $20,000";
  if (!within(body.max_open_positions, 1, MAX_SYMBOLS, true)) return `Open positions must be 1 to ${MAX_SYMBOLS}`;
  if (!within(body.max_orders_per_day, 8, 200, true)) return "Orders per day must be 8 to 200";
  if (body.pass_mark_pct != null && !within(body.pass_mark_pct, -100, 1000, false)) return "Pass mark must be a percentage";
  return {
    symbols,
    max_position_usd: body.max_position_usd as number,
    max_open_positions: body.max_open_positions as number,
    max_orders_per_day: body.max_orders_per_day as number,
    pass_mark_pct: (body.pass_mark_pct as number | null | undefined) ?? null,
  };
}

export async function saveSettings(
  db: D1Database,
  userId: string,
  s: Exclude<ReturnType<typeof parseSettings>, string>,
): Promise<void> {
  await db
    .prepare(
      `UPDATE trade_bot_config
       SET symbols_json = ?, max_position_usd = ?, max_open_positions = ?,
           max_orders_per_day = ?, pass_mark_pct = ?, updated_at = unixepoch()
       WHERE user_id = ?`,
    )
    .bind(
      JSON.stringify(s.symbols), s.max_position_usd, s.max_open_positions,
      s.max_orders_per_day, s.pass_mark_pct, userId,
    )
    .run();
}
