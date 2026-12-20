import type { Env, TradeProfile } from "../types";
import { createBroker, type Broker, type BrokerPosition } from "./broker";
import { newId } from "./crypto";
import { roundPrice, submitOrder, syncOrders, syncPositions } from "./orders";
import { addDays, classifySession, easternTime, type CalendarDay, type SessionInfo } from "./session";
import { lastFullMonth, latestStockList } from "./stocklist";
import { makePlan, normalRange, PAST_TEST, RULES, targetWeights, type PlanLine, type Risk } from "./strategy";

/** The index fund the bot is compared with. */
export const BENCHMARK = "SPY";
/** Starts after the jumpy first half hour, and leaves time to finish before the close. */
const TRADE_FROM = 10 * 60;
const STOP_BEFORE_CLOSE = 15;
/** Until noon, wait for every wanted stock to have a price. After that, plan without the missing ones. */
const PLAN_ANYWAY_FROM = 12 * 60;
/** Keeps one check well inside Alpaca's 200 requests a minute. The rest go out 5 minutes later. */
const MAX_ORDERS_PER_TICK = 40;
/**
 * Two limits checked again on every order, whatever the strategy asked for, so a mistake in
 * it cannot place one huge order or an endless stream of them. Sales are never blocked by them.
 */
const POSITION_LIMIT_ROOM = 1.05;
const MAX_BUYS_PER_DAY = 250;
/** Tries per stock before giving up on it for the month. */
const MAX_TRIES = 5;
const LOCK_SECONDS = 240;
const STALE_ORDER_SECONDS = 8 * 60;
/**
 * Orders are limits a little worse than the price on screen, which is 15 minutes old on the
 * free plan. They fill at the real price; the limit only guards against a wild one.
 */
const PRICE_ROOM = 0.01;
/** Alpaca takes part-share orders from $1. Less than this left to buy counts as finished. */
const SMALLEST_BUY_USD = 2;
const EXIT = "exit";

export type BotConfig = {
  user_id: string;
  enabled: number;
  run_broker: string | null;
  run_started_at: number | null;
  run_risk: Risk | null;
  run_max_position_pct: number | null;
  run_capital: number | null;
  run_start_equity: number | null;
  run_start_spy: number | null;
  selling_out: number;
  last_tick_at: number | null;
  last_session: string | null;
  last_error: string | null;
  /** When it was last started, stopped or told to sell everything. */
  updated_at: number;
};

export async function getConfig(db: D1Database, userId: string): Promise<BotConfig> {
  // The unused columns belong to the earlier strategy.
  await db
    .prepare(
      `INSERT OR IGNORE INTO trade_bot_config
         (user_id, symbols_json, max_position_usd, max_open_positions, max_orders_per_day)
       VALUES (?, '[]', 0, 0, 0)`,
    )
    .bind(userId)
    .run();
  return (await db
    .prepare(
      `SELECT user_id, enabled, run_broker, run_started_at, run_risk, run_max_position_pct, run_capital,
              run_start_equity, run_start_spy, selling_out, last_tick_at, last_session, last_error, updated_at
       FROM trade_bot_config WHERE user_id = ?`,
    )
    .bind(userId)
    .first<BotConfig>())!;
}

export async function getProfile(db: D1Database, userId: string): Promise<TradeProfile> {
  const row = await db
    .prepare(
      `SELECT user_id, risk_tolerance, investment_goals, max_position_pct,
              stop_loss_pct, take_profit_pct, portfolio_value
       FROM trade_profiles WHERE user_id = ?`,
    )
    .bind(userId)
    .first<TradeProfile>();
  return (
    row ?? {
      user_id: userId,
      risk_tolerance: "moderate",
      investment_goals: null,
      max_position_pct: 0.1,
      stop_loss_pct: 0.05,
      take_profit_pct: 0.15,
      portfolio_value: 100_000,
    }
  );
}

export async function currentSession(broker: Broker, now: Date): Promise<SessionInfo> {
  const { date } = easternTime(now);
  return classifySession(now, await broker.getCalendar(date, addDays(date, 1)));
}

/** Cron entry point: one tick for every account that has used the bot. */
export async function runAllBots(env: Env, scheduledAt: Date): Promise<void> {
  const users = await env.DB.prepare(
    `SELECT c.user_id FROM trade_bot_config c
     JOIN app_memberships m ON m.user_id = c.user_id AND m.app_id = ?
     WHERE m.status = 'active' AND c.run_broker IS NOT NULL AND c.run_capital IS NOT NULL`,
  )
    .bind(env.APP_ID || "trade")
    .all<{ user_id: string }>();
  for (const { user_id } of users.results) {
    const result = await runTick(env, user_id, scheduledAt);
    console.log(JSON.stringify({ event: "bot_tick", ...result }));
  }
}

export type TickResult = { session: string | null; orders: number; note?: string; error?: string };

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
  if (!lock.meta.changes) return { session: null, orders: 0, note: "previous tick still running" };

  let result: TickResult;
  try {
    result = await tick(env, userId, now, nowSec);
  } catch (e) {
    result = { session: null, orders: 0, error: e instanceof Error ? e.message : String(e) };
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
  if (config.run_capital == null || config.run_risk == null) return { session: null, orders: 0, note: "no run" };
  const broker = await createBroker(env, userId, now);
  if (broker.name !== config.run_broker) {
    throw new Error(
      `This run was started on "${config.run_broker}" but the broker is now "${broker.name}". Press Start to begin a new run.`,
    );
  }

  const { date, minutes } = easternTime(now);
  const calendar = await broker.getCalendar(date, addDays(date, 1));
  const { session } = classifySession(now, calendar);
  const stale = { buy: STALE_ORDER_SECONDS, sell: STALE_ORDER_SECONDS };
  const problems = await syncOrders(db, broker, userId, nowSec, stale);
  const error = problems.length ? `Could not follow up some orders: ${problems.join("; ")}` : undefined;
  const idle = (note: string): TickResult => ({ session, orders: 0, note, error });

  if (!config.enabled) return idle("stopped");
  const today = calendar.find((d) => d.date === date);
  if (session !== "regular" || !today || minutes < TRADE_FROM || minutes >= closeMinutes(today) - STOP_BEFORE_CLOSE) {
    return idle("outside trading hours");
  }

  const positions = await syncPositions(db, broker, userId, nowSec);
  let change = await openChange(db, config);
  if (change && change.as_of !== (config.selling_out ? EXIT : lastFullMonth(now))) {
    await db
      .prepare(`UPDATE strategy_changes SET status = 'done', finished_at = ?, note = 'Not finished before the next change' WHERE id = ?`)
      .bind(nowSec, change.id)
      .run();
    change = null;
  }
  if (!change) {
    const made = await planChange(env, config, broker, positions, now, nowSec, date);
    if (typeof made === "string") return idle(made);
    change = made;
  }
  return { session, error, ...(await carryOut(db, config, broker, positions, change, nowSec)) };
}

const closeMinutes = (d: CalendarDay) => Number(d.close.slice(0, 2)) * 60 + Number(d.close.slice(3, 5));

type Change = {
  id: string;
  as_of: string;
  created_at: number;
  status: "selling" | "buying" | "done";
  plan: PlanLine[];
};

const runKey = (c: BotConfig) => [c.user_id, c.run_broker, c.run_started_at] as const;

async function openChange(db: D1Database, config: BotConfig): Promise<Change | null> {
  const row = await db
    .prepare(
      `SELECT id, as_of, created_at, status, plan_json FROM strategy_changes
       WHERE user_id = ? AND broker = ? AND run_started_at = ? AND status <> 'done'
       ORDER BY created_at DESC LIMIT 1`,
    )
    .bind(...runKey(config))
    .first<Omit<Change, "plan"> & { plan_json: string }>();
  if (!row) return null;
  const { plan_json, ...rest } = row;
  return { ...rest, plan: JSON.parse(plan_json) as PlanLine[] };
}

/** Decides what to hold for the month and writes it down, or says why there is nothing to do. */
async function planChange(
  env: Env,
  config: BotConfig,
  broker: Broker,
  positions: BrokerPosition[],
  now: Date,
  nowSec: number,
  day: string,
): Promise<Change | string> {
  const db = env.DB;
  const month = config.selling_out ? EXIT : lastFullMonth(now);
  const exists = await db
    .prepare(`SELECT 1 FROM strategy_changes WHERE user_id = ? AND broker = ? AND run_started_at = ? AND as_of = ?`)
    .bind(...runKey(config), month)
    .first();
  if (exists) return "nothing to change until next month";

  const held = new Map(positions.filter((p) => p.quantity > 0).map((p) => [p.symbol, p.quantity]));
  let plan: PlanLine[];
  if (config.selling_out) {
    plan = [...held.keys()].map((symbol) => ({ symbol, action: "sell", quantity: 0, reason: "selling everything" }));
  } else {
    const list = await latestStockList(db, broker.name);
    if (list?.as_of !== month) throw new Error(`The stock list for ${month} is not ready, so the portfolio could not be updated`);
    const { equity } = await broker.getAccount();
    if (equity == null) throw new Error("The broker did not report the account's value");
    const quotes = await freshQuotes(broker, [...new Set([BENCHMARK, ...list.items.map((x) => x.symbol), ...held.keys()])], nowSec);
    const spy = quotes[BENCHMARK];
    if (!spy) throw new Error(`No price for ${BENCHMARK}`);
    if (config.run_start_spy == null) {
      await db
        .prepare(`UPDATE trade_bot_config SET run_start_spy = ? WHERE user_id = ?`)
        .bind((spy.bid + spy.ask) / 2, config.user_id)
        .run();
    }
    const targets = targetWeights(list.items, config.run_risk!, config.run_max_position_pct!);
    const unpriced = [...targets.keys()].filter((s) => !quotes[s]);
    if (unpriced.length && easternTime(now).minutes < PLAN_ANYWAY_FROM) {
      return `waiting for a price for ${unpriced.slice(0, 5).join(", ")}`;
    }
    plan = makePlan({
      items: list.items,
      targets,
      held,
      quotes,
      value: runValue(config, equity),
    });
  }

  const change: Change = { id: newId("chg"), as_of: month, created_at: nowSec, status: "selling", plan };
  await db.batch([
    db
      .prepare(
        `INSERT INTO strategy_changes (id, user_id, broker, run_started_at, as_of, trade_day, created_at, status, plan_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'selling', ?)`,
      )
      .bind(change.id, ...runKey(config), month, day, nowSec, JSON.stringify(plan)),
    ...plan.map((l) =>
      db
        .prepare(
          `INSERT INTO trade_decisions (user_id, broker, decided_at, session, symbol, action, reason, mid)
           VALUES (?, ?, ?, 'regular', ?, ?, ?, ?)`,
        )
        .bind(config.user_id, broker.name, nowSec, l.symbol, l.action, l.reason, l.price ?? null),
    ),
  ]);
  return change;
}

/** What the strategy's money is worth: what it started with, plus what the account has made since. */
const runValue = (c: BotConfig, equity: number) => c.run_capital! + (equity - c.run_start_equity!);

/** Sends the next orders toward the plan. Sells first, then buys with the cash that is there. */
async function carryOut(
  db: D1Database,
  config: BotConfig,
  broker: Broker,
  positions: BrokerPosition[],
  change: Change,
  nowSec: number,
): Promise<Pick<TickResult, "orders" | "note">> {
  const held = new Map(positions.map((p) => [p.symbol, p.quantity]));
  const past = await db
    .prepare(
      `SELECT symbol, SUM(created_at >= ?) AS tries, SUM(status IN ('pending', 'submitted')) AS open,
              MAX(CASE WHEN status = 'rejected' THEN message END) AS refused
       FROM trade_orders WHERE user_id = ? AND broker = ? AND source = 'bot' AND created_at >= ? GROUP BY symbol`,
    )
    // Orders cancelled by pressing Stop do not use up tries.
    .bind(Math.max(change.created_at, config.updated_at), config.user_id, broker.name, change.created_at)
    .all<{ symbol: string; tries: number; open: number; refused: string | null }>();
  const history = new Map(past.results.map((r) => [r.symbol, r]));

  const trades = change.plan.filter((l) => l.action === "buy" || l.action === "sell");
  const missing = (l: PlanLine) => l.quantity - (held.get(l.symbol) ?? 0);
  const unfinished = (side: "buy" | "sell") =>
    trades.filter((l) => l.action === side && (side === "buy" ? missing(l) * (l.price ?? 0) > SMALLEST_BUY_USD : missing(l) < -1e-5));
  const left = (side: "buy" | "sell") => unfinished(side).filter((l) => (history.get(l.symbol)?.tries ?? 0) < MAX_TRIES);
  const isOpen = (l: PlanLine) => Boolean(history.get(l.symbol)?.open);

  const patient = nowSec - change.created_at < RULES.patienceSeconds;
  const problems = new Map<string, string>();

  /** One round of orders on one side. Busy means there is a reason to come back to it. */
  const round = async (side: "buy" | "sell"): Promise<{ sent: number; busy: boolean; stopped?: boolean }> => {
    const open = trades.some((l) => l.action === side && isOpen(l));
    const todo = left(side).filter((l) => !isOpen(l));
    if (!todo.length) return { sent: 0, busy: open };
    const quotes = await freshQuotes(broker, todo.map((l) => l.symbol), nowSec);
    const limits = side === "buy" ? await buyLimits(db, config, broker, nowSec) : null;
    let cash = limits?.cash ?? 0;
    let sent = 0;
    let later = 0;
    for (const l of todo) {
      if (sent === MAX_ORDERS_PER_TICK) {
        later += 1;
        continue;
      }
      const quote = quotes[l.symbol];
      const wide = quote && (quote.ask - quote.bid) / quote.bid > RULES.maxSpread;
      if (!quote || (wide && (side === "buy" || patient))) {
        if (patient) later += 1;
        else problems.set(l.symbol, quote ? "the gap between buying and selling prices stayed too wide" : "no price to trade at");
        continue;
      }
      // Selling all of it uses the exact holding. Otherwise round down, never past what is held or wanted.
      const quantity = l.quantity === 0 ? held.get(l.symbol)! : Math.floor(Math.abs(missing(l)) * 1e6 + 1e-3) / 1e6;
      const limit = roundPrice(side === "buy" ? quote.ask * (1 + PRICE_ROOM) : quote.bid * (1 - PRICE_ROOM));
      if (limits) {
        const after = ((held.get(l.symbol) ?? 0) + quantity) * quote.ask;
        const refusal =
          after > limits.perStock ? "over the limit for one stock"
          : limits.buysLeft - sent <= 0 ? "over the limit of purchases for one day"
          : quantity * limit > cash ? "not enough cash"
          : null;
        if (refusal) {
          problems.set(l.symbol, refusal);
          continue;
        }
      }
      if (!(await stillEnabled(db, config.user_id))) return { sent, busy: true, stopped: true };
      const order = await submitOrder(db, broker, {
        userId: config.user_id,
        symbol: l.symbol,
        side,
        orderType: "limit",
        quantity,
        limitPrice: limit,
        session: "regular",
        source: "bot",
        quote,
        holding: side === "sell" ? positions.find((p) => p.symbol === l.symbol) : undefined,
        now: nowSec,
      });
      sent += 1;
      if (side === "buy" && order.status !== "rejected") cash -= quantity * limit;
    }
    return { sent, busy: open || sent > 0 || later > 0 };
  };

  // Buying waits for every sale to be finished or given up on, so it never needs borrowed money.
  for (const side of change.status === "selling" ? (["sell", "buy"] as const) : (["buy"] as const)) {
    if (side === "buy" && change.status === "selling") {
      await db.prepare(`UPDATE strategy_changes SET status = 'buying' WHERE id = ?`).bind(change.id).run();
    }
    const r = await round(side);
    if (r.stopped) return { orders: r.sent, note: "stopped" };
    if (r.busy) return { orders: r.sent, note: side === "sell" ? "selling" : "buying" };
  }

  // Nothing more can be done this month. Say what did not work out.
  const failed = [...unfinished("sell"), ...unfinished("buy")].map(
    (l) => `${l.symbol}: ${history.get(l.symbol)?.refused ?? problems.get(l.symbol) ?? "did not fill"}`,
  );
  const note = failed.length ? `${failed.length} not finished. ${failed.slice(0, 10).join("; ")}` : null;
  await db.batch([
    db
      .prepare(`UPDATE strategy_changes SET status = 'done', finished_at = ?, note = ? WHERE id = ?`)
      .bind(nowSec, note?.slice(0, 1000) ?? null, change.id),
    ...(change.as_of === EXIT
      ? [db.prepare(`UPDATE trade_bot_config SET enabled = 0, selling_out = 0, updated_at = ? WHERE user_id = ?`).bind(nowSec, config.user_id)]
      : []),
  ]);
  return { orders: 0, note: change.as_of === EXIT ? "everything sold" : "portfolio up to date" };
}

/** Prices older than this are left out: the stock may be halted. The free plan's are 15 minutes old. */
const MAX_PRICE_AGE_MS = 60 * 60_000;

async function freshQuotes(broker: Broker, symbols: string[], nowSec: number) {
  const quotes = await broker.getQuotes(symbols, "regular");
  return Object.fromEntries(Object.entries(quotes).filter(([, q]) => nowSec * 1000 - q.at <= MAX_PRICE_AGE_MS));
}

/** What may still be bought: cash not promised to open orders, the most in one stock, and purchases today. */
async function buyLimits(db: D1Database, config: BotConfig, broker: Broker, nowSec: number) {
  const [account, orders] = await Promise.all([
    broker.getAccount(),
    db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN status IN ('pending', 'submitted') THEN (quantity - filled_quantity) * limit_price END), 0) AS promised,
                SUM(created_at >= ?) AS today
         FROM trade_orders WHERE user_id = ? AND broker = ? AND side = 'buy'
           AND (created_at >= ? OR status IN ('pending', 'submitted'))`,
      )
      .bind(nowSec - 12 * 3600, config.user_id, broker.name, nowSec - 12 * 3600)
      .first<{ promised: number; today: number | null }>(),
  ]);
  return {
    cash: (account.cash ?? 0) - (orders?.promised ?? 0),
    perStock: account.equity == null ? 0 : runValue(config, account.equity) * config.run_max_position_pct! * POSITION_LIMIT_ROOM,
    buysLeft: MAX_BUYS_PER_DAY - (orders?.today ?? 0),
  };
}

async function stillEnabled(db: D1Database, userId: string): Promise<boolean> {
  const row = await db
    .prepare(`SELECT enabled FROM trade_bot_config WHERE user_id = ?`)
    .bind(userId)
    .first<{ enabled: number }>();
  return row?.enabled === 1;
}

/** The newest 100 decisions, or only the trades. Two statements so each matches its index. */
export async function recentDecisions(db: D1Database, userId: string, tradesOnly: boolean) {
  const rows = await db
    .prepare(
      `SELECT id, decided_at, symbol, action, reason
       FROM trade_decisions
       WHERE user_id = ? ${tradesOnly ? "AND action IN ('buy', 'sell')" : ""}
       ORDER BY id DESC LIMIT 100`,
    )
    .bind(userId)
    .all();
  return rows.results;
}

/** The run against SPY, the whole list, and what was normal on past prices. */
export async function getScorecard(db: D1Database, config: BotConfig, equity: number | null) {
  if (!config.run_broker || config.run_started_at == null || config.run_capital == null) return null;
  const [days, change] = await Promise.all([
    db
      .prepare(
        `SELECT day, value, spy_pct, list_pct, max_drawdown_pct, holdings FROM strategy_days
         WHERE user_id = ? AND broker = ? AND run_started_at = ? ORDER BY day DESC LIMIT 400`,
      )
      .bind(...runKey(config))
      .all<{ day: string; value: number; spy_pct: number | null; list_pct: number | null; max_drawdown_pct: number; holdings: number }>(),
    db
      .prepare(
        `SELECT as_of, trade_day, status, note FROM strategy_changes
         WHERE user_id = ? AND broker = ? AND run_started_at = ? ORDER BY created_at DESC LIMIT 1`,
      )
      .bind(...runKey(config))
      .first<{ as_of: string; trade_day: string; status: string; note: string | null }>(),
  ]);
  const count = await db
    .prepare(`SELECT COUNT(*) AS n FROM strategy_days WHERE user_id = ? AND broker = ? AND run_started_at = ?`)
    .bind(...runKey(config))
    .first<{ n: number }>();
  const last = days.results[0] ?? null;
  const value = equity != null ? runValue(config, equity) : (last?.value ?? config.run_capital);
  const risk = config.run_risk!;
  const closePct = last ? (last.value / config.run_capital - 1) * 100 : null;
  return {
    started_at: config.run_started_at,
    risk,
    capital: config.run_capital,
    value,
    net_pnl: value - config.run_capital,
    net_pct: (value / config.run_capital - 1) * 100,
    /** Everything below is as of this close, so the comparison is like for like. */
    last_day: last?.day ?? null,
    close_pct: closePct,
    spy_pct: last?.spy_pct ?? null,
    list_pct: last?.list_pct ?? null,
    ahead_of_spy: closePct == null || last?.spy_pct == null ? null : closePct > last.spy_pct,
    max_drawdown_pct: last?.max_drawdown_pct ?? 0,
    trading_days: count?.n ?? 0,
    normal: count?.n ? normalRange(risk, count.n) : null,
    past_test: PAST_TEST[risk],
    change,
  };
}

const IN_USE = "Another user is already running the bot on this account";

/** Everyone shares one broker account, so only one person's bot may act on it. */
async function usedByAnother(db: D1Database, userId: string): Promise<boolean> {
  return Boolean(await db.prepare(`SELECT 1 FROM trade_bot_config WHERE enabled = 1 AND user_id <> ?`).bind(userId).first());
}

/**
 * Turns the bot on. Continues the current run, or begins a fresh one the first time, after
 * a broker change, or when asked to. A fresh run takes its limits from the Profile page and
 * needs an empty account, because the account's value is the run's scorecard.
 */
export async function startBot(
  env: Env,
  userId: string,
  now: Date,
  newRun: boolean,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const db = env.DB;
  if (await usedByAnother(db, userId)) return { ok: false, error: IN_USE };

  const config = await getConfig(db, userId);
  const broker = await createBroker(env, userId, now);
  const account = await broker.getAccount(); // fails here, not at 10 AM, if the keys are wrong
  const nowSec = Math.floor(now.getTime() / 1000);
  // A run from the earlier strategy has no capital recorded, so it cannot be continued.
  const fresh = newRun || config.run_broker !== broker.name || config.run_capital == null;

  if (!fresh) {
    if (await hasEnded(db, config)) return { ok: false, error: "This run has ended. Start a new run instead" };
    await db
      .prepare(
        `UPDATE trade_bot_config SET enabled = 1, last_error = NULL, failing_since = NULL, updated_at = ? WHERE user_id = ?`,
      )
      .bind(nowSec, userId)
      .run();
    return { ok: true };
  }

  if (config.enabled) return { ok: false, error: "Stop the bot before starting a new run" };
  await syncOrders(db, broker, userId, nowSec);
  const open = await db
    .prepare(`SELECT 1 FROM trade_orders WHERE user_id = ? AND broker = ? AND status IN ('pending', 'submitted')`)
    .bind(userId, broker.name)
    .first();
  const holding = (await broker.getPositions()).map((p) => p.symbol);
  if (open || holding.length) {
    const what = holding.length ? `It holds ${holding.slice(0, 5).join(", ")}${holding.length > 5 ? " and more" : ""}` : "It has an open order";
    return { ok: false, error: `A new run needs an empty account. ${what}. Sell or cancel that first` };
  }
  if (!(account.equity! > 0)) return { ok: false, error: "The account has no money in it" };

  const profile = await getProfile(db, userId);
  await db
    .prepare(
      `UPDATE trade_bot_config
       SET enabled = 1, run_broker = ?, run_started_at = ?, run_risk = ?, run_max_position_pct = ?, run_capital = ?,
           run_start_equity = ?, run_start_spy = NULL, selling_out = 0, last_error = NULL, failing_since = NULL, updated_at = ?
       WHERE user_id = ?`,
    )
    .bind(
      broker.name, nowSec, profile.risk_tolerance, profile.max_position_pct,
      Math.min(profile.portfolio_value, account.equity!), account.equity!, nowSec, userId,
    )
    .run();
  return { ok: true };
}

/** True once everything was sold on request. The run's result then stays as it was. */
export async function hasEnded(db: D1Database, config: BotConfig): Promise<boolean> {
  return Boolean(
    await db
      .prepare(
        `SELECT 1 FROM strategy_changes WHERE user_id = ? AND broker = ? AND run_started_at = ? AND as_of = ? AND status = 'done'`,
      )
      .bind(...runKey(config), EXIT)
      .first(),
  );
}

/** Sells everything over the next checks in regular hours, then turns the bot off. */
export async function sellOut(env: Env, userId: string, now: Date): Promise<{ ok: true } | { ok: false; error: string }> {
  const db = env.DB;
  if (await usedByAnother(db, userId)) return { ok: false, error: IN_USE };
  const config = await getConfig(db, userId);
  if (config.run_capital == null) return { ok: false, error: "There is no run to end" };
  const nowSec = Math.floor(now.getTime() / 1000);
  const broker = await createBroker(env, userId, now);
  if (broker.name !== config.run_broker) return { ok: false, error: "The broker has changed since this run started" };
  // Already ended, but something could not be sold then: try that again.
  const ended = await hasEnded(db, config);
  if (ended && !(await broker.getPositions()).length) return { ok: false, error: "There is no run to end" };
  await syncOrders(db, broker, userId, nowSec, { buy: 0, sell: Infinity });
  await db.batch([
    ...(ended ? [deleteChanges(db, config, [EXIT])] : []),
    db
      .prepare(
        `UPDATE strategy_changes SET status = 'done', finished_at = ?, note = 'Ended early to sell everything'
         WHERE user_id = ? AND broker = ? AND run_started_at = ? AND status <> 'done' AND as_of <> ?`,
      )
      .bind(nowSec, ...runKey(config), EXIT),
    db
      .prepare(`UPDATE trade_bot_config SET enabled = 1, selling_out = 1, updated_at = ? WHERE user_id = ?`)
      .bind(nowSec, userId),
  ]);
  return { ok: true };
}

/** Changes your mind part-way through selling everything: this month's portfolio is planned and bought again. */
export async function keepStocks(env: Env, userId: string, now: Date): Promise<{ ok: true } | { ok: false; error: string }> {
  const db = env.DB;
  if (await usedByAnother(db, userId)) return { ok: false, error: IN_USE };
  const config = await getConfig(db, userId);
  if (!config.selling_out) return { ok: false, error: "The bot is not selling everything" };
  const nowSec = Math.floor(now.getTime() / 1000);
  const broker = await createBroker(env, userId, now);
  await syncOrders(db, broker, userId, nowSec, { buy: 0, sell: 0 });
  await db.batch([
    deleteChanges(db, config, [EXIT, lastFullMonth(now)]),
    db
      .prepare(`UPDATE trade_bot_config SET enabled = 1, selling_out = 0, updated_at = ? WHERE user_id = ?`)
      .bind(nowSec, userId),
  ]);
  return { ok: true };
}

const deleteChanges = (db: D1Database, config: BotConfig, months: [string, string?]) =>
  db
    .prepare(`DELETE FROM strategy_changes WHERE user_id = ? AND broker = ? AND run_started_at = ? AND as_of IN (?, ?)`)
    .bind(...runKey(config), months[0], months[1] ?? months[0]);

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
