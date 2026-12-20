import { afterEach, describe, expect, it, vi } from "vitest";
import type { Results } from "../src/web/api";
import { axisTicks, heldNow, summarize } from "../src/web/results";
import { createApp } from "../src/worker/app";
import { runTick, startBot } from "../src/worker/lib/bot";
import { getForecastDays, getRecord } from "../src/worker/lib/forecast";
import { closedTrades, getResults, type BotFill } from "../src/worker/lib/results";
import { recordDay } from "../src/worker/lib/scorecard";
import { ensureStockList } from "../src/worker/lib/stocklist";
import type { Env } from "../src/worker/types";
import { testDb } from "./d1";

const USER = "user_trader_001";
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const at = (time: string) => new Date(time).getTime() / 1000;
const fill = (side: "buy" | "sell", quantity: number, price: number, time: string, symbol = "AAA"): BotFill =>
  ({ symbol, side, quantity, price, at: at(time) });

describe("profit on closed trades", () => {
  it("measures each sale against the average price paid", () => {
    const trades = closedTrades([
      fill("buy", 10, 100, "2026-10-01T15:00:00Z"),
      fill("buy", 10, 120, "2026-11-02T15:00:00Z"),
      fill("sell", 5, 130, "2026-12-01T15:00:00Z"),
      fill("sell", 15, 100, "2026-12-15T15:00:00Z"),
    ]);
    expect(trades).toMatchObject([
      { day: "2026-12-01", quantity: 5, paid: 110, sold: 130, profit: 100 },
      { day: "2026-12-15", quantity: 15, paid: 110, sold: 100, profit: -150 },
    ]);
  });

  it("counts a sale sent as several orders once, on the New York day", () => {
    const trades = closedTrades([
      fill("buy", 10, 100, "2026-11-02T15:00:00Z"),
      fill("sell", 4, 110, "2026-12-01T20:40:00Z"),
      fill("sell", 6, 105, "2026-12-02T01:00:00Z"), // still 1 December in New York
    ]);
    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({ day: "2026-12-01", quantity: 10, sold: 107 });
    expect(trades[0]!.profit).toBeCloseTo(70, 10);
  });

  it("leaves out a sale whose cost is unknown, and carries on after it", () => {
    const trades = closedTrades([
      fill("sell", 1, 50, "2026-11-01T15:00:00Z", "NEW"),
      fill("buy", 10, 100, "2026-11-02T15:00:00Z"),
      fill("sell", 100, 11, "2026-12-01T15:00:00Z"), // after a 10-for-1 split
      fill("buy", 10, 12, "2027-01-04T15:00:00Z"),
      fill("sell", 10, 13, "2027-02-01T15:00:00Z"),
    ]);
    expect(trades).toMatchObject([{ day: "2027-02-01", paid: 12, profit: 10 }]);
  });
});

const data = (over: Partial<Results> = {}): Results => ({
  run: { started_day: "2026-11-30", capital: 1000, simulated: false },
  days: [
    { day: "2026-12-01", value: 1010, spy_pct: 2, list_pct: null },
    { day: "2026-12-02", value: 1010, spy_pct: 1, list_pct: 0 },
    { day: "2026-12-11", value: 990, spy_pct: 1, list_pct: 1 },
    { day: "2026-12-18", value: 1089, spy_pct: 3.02, list_pct: 2 },
  ],
  trades: [
    { day: "2026-12-01", symbol: "AAA", quantity: 1, paid: 10, sold: 12, profit: 2 },
    { day: "2026-12-18", symbol: "BBB", quantity: 1, paid: 10, sold: 9, profit: -1 },
    { day: "2026-12-18", symbol: "CCC", quantity: 1, paid: 10, sold: 10, profit: 0.001 },
  ],
  holdings: [],
  forecasts: [{ day: "2026-12-11", right: 40, wrong: 60 }, { day: "2026-12-18", right: 55, wrong: 45 }],
  ...over,
});

describe("results for a time period", () => {
  it("counts the whole run from its starting money", () => {
    const s = summarize(data(), "run");
    expect(s.profit).toBeCloseTo(89, 10);
    expect(s.run_pct).toBeCloseTo(8.9, 10);
    expect(s.spy_pct).toBeCloseTo(3.02, 10);
    expect(s.days).toEqual({ good: 2, bad: 1, even: 1 });
    // Up 1% against 2%, flat against a fall, down against flat, up 10% against 2%.
    expect(s.beat_spy).toEqual({ days: 2, of: 4 });
    expect(s.trade_tally).toEqual({ good: 1, bad: 1, even: 1 });
    expect(s.trade_profit).toBeCloseTo(1.001, 10);
    expect(s.forecasts).toMatchObject({ good: 95, bad: 105 });
    expect(s.points[0]).toEqual({ day: null, run: 0, spy: 0, list: 0 });
    expect(s.points).toHaveLength(5);
  });

  it("starts a shorter period at the close before it", () => {
    const s = summarize(data(), "week");
    expect(s.points.map((p) => p.day)).toEqual(["2026-12-11", "2026-12-18"]);
    expect(s.points[0]).toMatchObject({ run: 0, spy: 0, list: 0 });
    expect(s.run_pct).toBeCloseTo(10, 10); // 990 to 1089
    expect(s.spy_pct).toBeCloseTo(2, 10); // not 2.02: it compounds
    expect(s.profit).toBeCloseTo(99, 10);
    expect(s.trades.map((t) => t.symbol)).toEqual(["BBB", "CCC"]);
    expect(s.forecasts).toMatchObject({ good: 55, bad: 45 });
  });

  it("gives table rows that add up to the totals, whatever they are grouped by", () => {
    const long = data({
      days: Array.from({ length: 250 }, (_, i) => ({
        day: new Date(Date.UTC(2026, 0, 5 + i, 12)).toISOString().slice(0, 10), value: 1000 + ((i * 37) % 90) - 40, spy_pct: i / 20, list_pct: 0,
      })),
      trades: [], forecasts: [],
    });
    for (const [period, unit] of [["month", "day"], ["quarter", "week"], ["run", "month"]] as const) {
      const s = summarize(long, period);
      expect(s.unit).toBe(unit);
      expect(s.groups.reduce((t, g) => t + g.profit!, 0)).toBeCloseTo(s.profit!, 6);
      expect(s.groups.reduce((t, g) => t * (1 + g.run_pct! / 100), 1)).toBeCloseTo(1 + s.run_pct! / 100, 10);
      expect(s.groups.reduce((t, g) => t + g.days.good, 0)).toBe(s.days.good);
      expect([...s.groups].sort((a, b) => b.key.localeCompare(a.key))).toEqual(s.groups);
    }
  });

  it("ends a month back on the last day when that month is shorter", () => {
    const s = summarize(data({
      days: ["2027-02-26", "2027-02-28", "2027-03-01", "2027-03-31"].map((day) => ({ day, value: 1000, spy_pct: 0, list_pct: 0 })),
      trades: [], forecasts: [],
    }), "month");
    expect(s.points.map((p) => p.day)).toEqual(["2027-02-28", "2027-03-01", "2027-03-31"]);
  });

  it("shows gaps as unknown, never as zero", () => {
    const empty = summarize(data({ days: [], trades: [], forecasts: [] }), "month");
    expect(empty).toMatchObject({ profit: null, run_pct: null, spy_pct: null, groups: [], newest_close: null });
    const before = summarize(data({ days: [], forecasts: [] }), "run"); // sold before the first close
    expect(before.groups[0]).toMatchObject({ key: "2026-12-18", profit: null, run_pct: null, trades: { good: 0, bad: 1, even: 1 } });
    const noSpy = summarize(data({ days: [{ day: "2026-12-01", value: 1010, spy_pct: null, list_pct: null }] }), "run");
    expect(noSpy.spy_pct).toBeNull();
    expect(noSpy.beat_spy.of).toBe(0);
  });

  it("sorts holdings best first and leaves out those without a price", () => {
    const { rows, tally, profit } = heldNow([
      { symbol: "LOW", quantity: 2, paid: 10, price: 8 },
      { symbol: "NONE", quantity: 2, paid: 10, price: null },
      { symbol: "HIGH", quantity: 2, paid: 10, price: 13 },
    ]);
    expect(rows.map((r) => [r.symbol, r.profit])).toEqual([["HIGH", 6], ["LOW", -4]]);
    expect(tally).toEqual({ good: 1, bad: 1, even: 0 });
    expect(profit).toBe(2);
  });

  it("picks round axis values around zero", () => {
    expect(axisTicks([0, 3.7, -1.2])).toEqual([-2, 0, 2, 4]);
    expect(axisTicks([0, 0.12])).toEqual([0, 0.05, 0.1, 0.15]);
    expect(axisTicks([0]).length).toBeGreaterThan(1);
  });
});

describe("the results request", () => {
  const FIRST = "2026-12-01";
  const utc = (day: string, time: string) => new Date(`${day}T${time}:00Z`);
  const newEnv = () => ({ DB: testDb(), APP_ID: "trade", SESSION_TTL_SECONDS: "3600", ALLOW_SIMULATED: "true" }) as Env;

  it("needs a login and the permission, and shows only your own run", async () => {
    const env = newEnv();
    vi.useFakeTimers({ now: utc(FIRST, "14:00"), toFake: ["Date"] });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    expect(await startBot(env, USER, utc(FIRST, "14:00"), false)).toEqual({ ok: true });
    const get = async (email?: string) => {
      const headers = { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" };
      const login = email
        ? await createApp().request("/api/auth/login", { method: "POST", headers, body: JSON.stringify({ email, password: "password123" }) }, env)
        : null;
      const Cookie = login?.headers.get("Set-Cookie")?.split(";")[0] ?? "";
      const res = await createApp().request("/api/bot/results", { headers: { Cookie } }, env);
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    expect((await get()).status).toBe(401);
    expect((await get("trader@example.com")).body).toMatchObject({ run: { capital: 100_000 } });

    const allow = (permissions: object) =>
      env.DB.prepare(
        `INSERT OR REPLACE INTO app_memberships (id, user_id, app_id, role, permissions_json, status)
         VALUES ('mem_2', 'user_noaccess_001', 'trade', 'trader', ?, 'active')`,
      ).bind(JSON.stringify(permissions)).run();
    await allow({ paper_trade: false });
    const refused = await get("noaccess@example.com");
    expect(refused.status).toBe(403);
    expect(refused.body).not.toHaveProperty("run");
    await allow({ paper_trade: true });
    expect(await get("noaccess@example.com")).toEqual({ status: 200, body: { run: null } });
  });

  it("is empty before the first run", async () => {
    expect(await getResults(newEnv(), USER, utc(FIRST, "14:00"))).toEqual({ run: null });
  });

  it("agrees with the account after two months of simulated trading", async () => {
    const env = newEnv();
    vi.useFakeTimers({ now: utc(FIRST, "14:00"), toFake: ["Date"] });
    await ensureStockList(env, utc(FIRST, "14:00"));
    expect(await startBot(env, USER, utc(FIRST, "14:00"), false)).toEqual({ ok: true });
    const tradingDay = async (day: string) => {
      vi.setSystemTime(utc(day, "14:00"));
      await ensureStockList(env, utc(day, "14:00"));
      for (let t = utc(day, "15:00").getTime(); t < utc(day, "17:00").getTime(); t += 300_000) {
        expect((await runTick(env, USER, new Date(t))).error).toBeUndefined();
      }
      expect(await recordDay(env, utc(day, "21:37"))).toBe(`recorded ${day}`);
    };
    await tradingDay(FIRST);
    await tradingDay("2026-12-31");
    await tradingDay("2027-01-04");

    const r = await getResults(env, USER, utc("2027-01-04", "21:37"));
    if (!r.run) throw new Error("no run");
    expect(r.run).toEqual({ started_day: FIRST, capital: 100_000, simulated: true });
    expect(r.days!.map((d) => d.day)).toEqual([FIRST, "2026-12-31", "2027-01-04"]);
    expect(r.trades!.length).toBeGreaterThan(0);
    // Profit on sales plus profit on what is still held is the whole profit.
    const closed = r.trades!.reduce((t, x) => t + x.profit, 0);
    const open = heldNow(r.holdings!).rows.reduce((t, x) => t + x.profit, 0);
    expect(closed + open).toBeCloseTo(summarize(r as Results, "run").profit!, 4);
  });

  it("says when the broker cannot be asked what is held", async () => {
    const env = newEnv();
    vi.useFakeTimers({ now: utc(FIRST, "14:00"), toFake: ["Date"] });
    await startBot(env, USER, utc(FIRST, "14:00"), false);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
    const keys = { ...env, ALPACA_API_KEY: "test", ALPACA_SECRET_KEY: "test" } as Env;
    expect((await getResults(keys, USER, utc(FIRST, "14:00"))).holdings).toBeNull(); // another broker
    await env.DB.prepare(`UPDATE trade_bot_config SET run_broker = 'alpaca'`).run();
    expect((await getResults(keys, USER, utc(FIRST, "14:00"))).holdings).toBeNull(); // broker offline
    vi.unstubAllGlobals();
    // Keys removed on purpose: the history still shows.
    const none = await getResults({ ...env, ALLOW_SIMULATED: undefined } as Env, USER, utc(FIRST, "14:00"));
    expect(none).toMatchObject({ run: { capital: 100_000 }, holdings: null });
  });

  it("counts forecasts the same way as the Research page", async () => {
    const { DB } = newEnv();
    const rows = [["A", 70, 5], ["B", 70, -5], ["C", 30, -5], ["D", 50, 5], ["E", 60, 1]] as const;
    for (const [symbol, beat, result] of rows) {
      await DB.prepare(
        `INSERT INTO research_forecasts (made_day, symbol, beat_pct, reason, result_day, result_pct, middle_pct)
         VALUES ('2026-12-04', ?, ?, 'x', '2026-12-11', ?, 1)`,
      ).bind(symbol, beat, result).run();
    }
    expect(await getForecastDays(DB, "2026-12-01")).toEqual([{ day: "2026-12-11", right: 2, wrong: 1 }]);
    expect(await getRecord(DB)).toMatchObject({ scored: 3, right_pct: 66.7 });
    expect(await getForecastDays(DB, "2026-12-12")).toEqual([]);
  });
});
