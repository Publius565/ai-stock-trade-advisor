import type { Env } from "../types";
import { BENCHMARK, getConfig } from "./bot";
import { createBroker } from "./broker";
import { createMarket, type Market } from "./market";
import { easternTime } from "./session";
import type { PlanLine } from "./strategy";

/** After the 4 PM close, with time for the closing prices to reach the free plan. */
const RECORD_FROM = 16 * 60 + 30;
const RECORD_UNTIL = 20 * 60;

/** Writes down each run's value after the close, once per trading day. */
export async function recordDay(env: Env, scheduledAt: Date, market?: Market): Promise<string> {
  const now = env.ALPACA_API_KEY ? new Date() : scheduledAt;
  const { date, minutes } = easternTime(now);
  if (minutes < RECORD_FROM || minutes >= RECORD_UNTIL) return "not now";
  const db = env.DB;
  const runs = await db
    .prepare(
      `SELECT c.user_id FROM trade_bot_config c
       JOIN app_memberships m ON m.user_id = c.user_id AND m.app_id = ?
       WHERE m.status = 'active' AND c.run_start_spy IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM strategy_days d WHERE d.user_id = c.user_id AND d.broker = c.run_broker
                           AND d.run_started_at = c.run_started_at AND d.day = ?)`,
    )
    .bind(env.APP_ID || "trade", date)
    .all<{ user_id: string }>();
  let written = 0;
  for (const { user_id } of runs.results) {
    const config = await getConfig(db, user_id);
    const broker = await createBroker(env, user_id, now);
    if (broker.name !== config.run_broker) continue;
    if (!(await broker.getCalendar(date, date)).some((d) => d.date === date)) return "not a trading day";
    const key = [user_id, config.run_broker, config.run_started_at] as const;
    const positions = (await broker.getPositions()).filter((p) => p.quantity > 0);
    // Over, with nothing held: its history stays as it is, apart from the day it finished.
    if (!config.enabled && !positions.length) {
      const justEnded = await db
        .prepare(`SELECT 1 FROM strategy_changes WHERE user_id = ? AND broker = ? AND run_started_at = ? AND finished_at >= ?`)
        .bind(...key, Math.floor(now.getTime() / 1000) - minutes * 60)
        .first();
      if (!justEnded) continue;
    }

    const change = await db
      .prepare(
        `SELECT trade_day, plan_json, list_index FROM strategy_changes
         WHERE user_id = ? AND broker = ? AND run_started_at = ? AND as_of <> 'exit' ORDER BY created_at DESC LIMIT 1`,
      )
      .bind(...key)
      .first<{ trade_day: string; plan_json: string; list_index: number }>();
    if (!change) continue;
    // Everything on that month's list, whether it was bought or not.
    const listed = (JSON.parse(change.plan_json) as PlanLine[]).filter((l) => l.reason !== "no longer on the list").map((l) => l.symbol);
    const closes = await (market ?? createMarket(env)).getCloses([BENCHMARK, ...listed], change.trade_day, date, "split");
    const spy = closes[BENCHMARK]?.at(-1);
    if (spy?.date !== date) throw new Error(`No closing price for ${BENCHMARK} on ${date} yet`);
    const growth = listed.flatMap((s) => {
      const c = closes[s];
      // A stock that has stopped trading keeps its last price.
      return c?.length && c[0]!.date === change.trade_day ? [c.at(-1)!.close / c[0]!.close] : [];
    });
    const list = growth.length ? change.list_index * (growth.reduce((t, x) => t + x, 0) / growth.length) : null;

    const { equity } = await broker.getAccount();
    if (equity == null) throw new Error("The broker did not report the account's value");
    const value = config.run_capital! + (equity - config.run_start_equity!);
    const before = await db
      .prepare(
        `SELECT peak, max_drawdown_pct FROM strategy_days
         WHERE user_id = ? AND broker = ? AND run_started_at = ? ORDER BY day DESC LIMIT 1`,
      )
      .bind(...key)
      .first<Drawdown>();
    const { peak, max_drawdown_pct } = nextDrawdown(before ?? { peak: config.run_capital!, max_drawdown_pct: 0 }, value);
    await db
      .prepare(
        `INSERT OR IGNORE INTO strategy_days
           (user_id, broker, run_started_at, day, at, value, spy_pct, list_pct, peak, max_drawdown_pct, holdings)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        ...key, date, Math.floor(now.getTime() / 1000), value, (spy.close / config.run_start_spy! - 1) * 100,
        list == null ? null : (list - 1) * 100, peak, max_drawdown_pct, positions.length,
      )
      .run();
    written += 1;
  }
  return written ? `recorded ${date}` : "nothing to record";
}

export type Drawdown = { peak: number; max_drawdown_pct: number };

/** Largest fall from a previous high, in percent, updated one day at a time. */
export function nextDrawdown(previous: Drawdown, value: number): Drawdown {
  const peak = Math.max(previous.peak, value);
  return { peak, max_drawdown_pct: Math.max(previous.max_drawdown_pct, (1 - value / peak) * 100) };
}
