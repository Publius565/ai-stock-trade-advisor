import { afterEach, describe, expect, it, vi } from "vitest";
import type { Results } from "../src/web/api";
import { axisTicks, heldNow, summarize } from "../src/web/results";
import { createApp } from "../src/worker/app";
import { getConfig, runTick, sellOut, startBot } from "../src/worker/lib/bot";
import type { Broker } from "../src/worker/lib/broker";
import { MockBroker } from "../src/worker/lib/mock";
import { submitOrder } from "../src/worker/lib/orders";
import { getForecastDays, getRecord } from "../src/worker/lib/forecast";
import { getGains } from "../src/worker/lib/gains";
import { followTrades, getResults, type Fill } from "../src/worker/lib/results";
import { recordDay } from "../src/worker/lib/scorecard";
import { ensureStockList } from "../src/worker/lib/stocklist";
import type { Env } from "../src/worker/types";
import { testDb } from "./d1";

const USER = "user_trader_001";
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const at = (time: string) => new Date(time).getTime() / 1000;
/** For a sale, `broker` is the shares and average cost it reported just before. */
const fill = (side: "buy" | "sell", quantity: number, price: number, day: string, broker?: [number, number], over: Partial<Fill> = {}): Fill =>
  ({ symbol: "AAA", side, quantity, price, held_before: broker?.[0] ?? null, cost_before: broker?.[1] ?? null, at: at(`${day}T15:00:00Z`), ...over });
const closedTrades = (fills: Fill[]) => followTrades(fills).trades;
const profits = (fills: Fill[]) => closedTrades(fills).map((t) => Math.round(t.profit * 1e6) / 1e6);

describe("profit on closed trades", () => {
  it("measures each sale against the average price paid, and adds up after partial sales", () => {
    // 400 was made in all. The broker's own average moves to 120 after the first sale, which would give 300.
    expect(closedTrades([
      fill("buy", 10, 100, "2026-10-01"),
      fill("buy", 10, 120, "2026-11-02"),
      fill("sell", 10, 130, "2026-12-01", [20, 110]),
      fill("sell", 10, 130, "2027-01-04", [10, 120]),
    ])).toMatchObject([
      { day: "2026-12-01", quantity: 10, paid: 110, sold: 130, profit: 200 },
      { day: "2027-01-04", quantity: 10, paid: 110, sold: 130, profit: 200 },
    ]);
  });

  it("counts a sale sent as several orders once, on the New York day", () => {
    const trades = closedTrades([
      fill("buy", 10, 100, "2026-11-02"),
      fill("sell", 4, 110, "2026-12-01", [10, 100]),
      fill("sell", 6, 105, "2026-12-01", [6, 100], { at: at("2026-12-02T01:00:00Z") }), // still 1 December in New York
    ]);
    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({ day: "2026-12-01", quantity: 10, paid: 100, sold: 107 });
    expect(trades[0]!.profit).toBeCloseTo(70, 10);
  });

  it("is right after a split, for part of a holding and for all of it", () => {
    // 10 at $100 become 100 at $10.
    expect(profits([fill("buy", 10, 100, "2026-11-02"), fill("sell", 5, 11, "2026-12-01", [100, 10]), fill("sell", 95, 9, "2027-01-04", [95, 10])])).toEqual([5, -95]);
    // 1 for 4: 100 at $2 become 25 at $8.
    expect(profits([fill("buy", 100, 2, "2026-11-02"), fill("sell", 25, 9, "2026-12-01", [25, 8])])).toEqual([25]);
    // Splits 2 for 1 twice, with a partial sale between them.
    expect(profits([fill("buy", 10, 40, "2026-10-01"), fill("sell", 10, 25, "2026-11-02", [20, 20]), fill("sell", 20, 12, "2026-12-01", [20, 10])])).toEqual([50, 40]);
    // 10 at $100 become 100 at $10, then 20 more at $13 make it $10.50 on average.
    expect(profits([fill("buy", 10, 100, "2026-10-01"), fill("buy", 20, 13, "2026-11-02"), fill("sell", 60, 11.5, "2026-12-01", [120, 10.5])])).toEqual([60]);
  });

  it("invents no profit when someone trades the same account by hand", () => {
    const bought = fill("buy", 10, 100, "2026-11-02");
    // 10 more bought by hand at $100, and everything sold at $100.
    expect(profits([bought, fill("sell", 20, 100, "2026-12-01", [20, 100])])).toEqual([0]);
    // Split 10 for 1, then 5 or 50 sold by hand, and the rest sold at cost.
    expect(profits([bought, fill("sell", 95, 10, "2026-12-01", [95, 10])])).toEqual([0]);
    expect(profits([bought, fill("sell", 50, 10, "2026-12-01", [50, 10])])).toEqual([0]);
  });

  it("starts afresh after everything is sold, and does not mind rounding", () => {
    expect(profits([
      fill("buy", 3.333333, 100, "2026-10-01"), fill("buy", 6.666666, 100, "2026-10-01"), fill("sell", 10, 90, "2026-11-02", [10, 77]),
      fill("buy", 10, 50, "2026-12-01"), fill("sell", 10, 55, "2027-01-04", [10, 50]),
    ])).toEqual([-100, 50]);
  });

  it("still counts sales from before the broker's numbers were saved", () => {
    expect(profits([fill("buy", 10, 100, "2026-11-02"), fill("sell", 4, 110, "2026-12-01"), fill("sell", 6, 90, "2027-01-04")])).toEqual([40, -60]);
  });

  it("leaves out a sale whose cost is unknown, counts it, and carries on after it", () => {
    const fills = [
      fill("sell", 1, 50, "2026-11-02", undefined, { symbol: "NEW" }),
      fill("buy", 10, 100, "2026-11-02"),
      fill("sell", 100, 11, "2026-12-01"), // split, on an order without the broker's numbers
      fill("buy", 10, 12, "2027-01-04"),
      fill("sell", 5, 13, "2027-02-01", [50, 0], { cost_before: null }), // split, and the broker sent no cost
      fill("buy", 10, 12, "2027-03-01"),
      fill("sell", 10, 13, "2027-04-01", [10, 12]),
    ];
    expect(profits(fills)).toEqual([10]);
    expect(followTrades(fills)).toMatchObject({ left_out: 3, holding: false });
    expect(followTrades([fill("buy", 10, 100, "2026-11-02"), fill("sell", 4, 110, "2026-12-01")])).toMatchObject({ left_out: 0, holding: true });
  });
});

describe("what is saved with a sale", () => {
  const NOW = at("2026-12-01T14:00:00Z");
  const order = { userId: USER, symbol: "SPY", side: "sell" as const, orderType: "limit" as const, quantity: 1, limitPrice: 1, session: "regular" as const, source: "bot" as const, now: NOW };
  /** A broker that fills everything at one price. */
  const filler = (price: number) =>
    ({ name: "mock", placeOrder: async (o: { quantity: number }) => ({ broker: "mock", broker_order_id: "x", status: "filled", filled_quantity: o.quantity, filled_price: price }) }) as unknown as Broker;

  it("never holds up the order when the broker's numbers are missing or senseless", async () => {
    const db = testDb();
    for (const v of [undefined as unknown as number, null as unknown as number, NaN, Infinity, 0, -5]) {
      expect((await submitOrder(db, filler(9), { ...order, holding: { quantity: v, avg_entry_price: v } })).status).toBe("filled");
    }
    expect((await submitOrder(db, filler(9), { ...order, holding: undefined })).status).toBe("filled");
    const rows = (await db.prepare("SELECT DISTINCT held_before, cost_before FROM trade_orders").all()).results;
    expect(rows).toEqual([{ held_before: null, cost_before: null }]);
  });

  async function started() {
    const env = { DB: testDb(), APP_ID: "trade", SESSION_TTL_SECONDS: "3600", ALLOW_SIMULATED: "true" } as Env;
    vi.useFakeTimers({ now: NOW * 1000, toFake: ["Date"] });
    const trade = async (symbol: string, over: object) => {
      await submitOrder(env.DB, filler(10), { ...order, symbol, side: "buy", ...over });
      await submitOrder(env.DB, filler(12), { ...order, symbol, holding: { quantity: 1, avg_entry_price: 10 }, ...over });
    };
    const trades = async () => (await getResults(env, USER, new Date())).trades;
    return { env, trade, trades };
  }

  it("uses only the bot's orders, from this run, and only your own", async () => {
    const { env, trade, trades } = await started();
    await trade("OLD", { now: NOW - 86_400 });
    expect(await startBot(env, USER, new Date(), false)).toEqual({ ok: true });
    await trade("MINE", {});
    await trade("OTHER", { userId: "user_noaccess_001" });
    await trade("HAND", { source: "manual" });
    expect(await trades()).toMatchObject([{ symbol: "MINE", profit: 2 }]);
  });

  it("puts a purchase before its sale, even when its fill was recorded later", async () => {
    const { env, trade, trades } = await started();
    expect(await startBot(env, USER, new Date(), false)).toEqual({ ok: true });
    await trade("LATE", {});
    await env.DB.prepare("UPDATE trade_orders SET filled_at = filled_at + 600 WHERE side = 'buy'").run();
    await env.DB.prepare("UPDATE trade_orders SET held_before = NULL, cost_before = NULL").run();
    expect(await trades()).toMatchObject([{ symbol: "LATE", profit: 2 }]);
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
  sales_left_out: 0,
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

  it("uses the broker's numbers when a stock splits between two monthly changes", async () => {
    const env = newEnv();
    vi.useFakeTimers({ now: utc(FIRST, "14:00"), toFake: ["Date"] });
    const month = async (day: string) => {
      vi.setSystemTime(utc(day, "14:00"));
      await ensureStockList(env, utc(day, "14:00"));
      for (let t = utc(day, "15:00").getTime(); t < utc(day, "17:00").getTime(); t += 300_000) {
        expect((await runTick(env, USER, new Date(t))).error).toBeUndefined();
      }
    };
    await ensureStockList(env, utc(FIRST, "14:00"));
    await startBot(env, USER, utc(FIRST, "14:00"), false);
    await month(FIRST);
    await sellOut(env, USER, utc("2026-12-02", "14:00"));

    // Overnight every stock splits 10 for 1 at the broker. The app's own buy orders still say the old numbers.
    const positions = MockBroker.prototype.getPositions;
    const place = MockBroker.prototype.placeOrder;
    vi.spyOn(MockBroker.prototype, "getPositions").mockImplementation(async function (this: MockBroker) {
      return (await positions.call(this)).map((p) => ({ ...p, quantity: p.quantity * 10, avg_entry_price: p.avg_entry_price / 10 }));
    });
    vi.spyOn(MockBroker.prototype, "placeOrder").mockImplementation(async function (this: MockBroker, o) {
      const r = await place.call(this, { ...o, quantity: o.quantity / 10 });
      return { ...r, filled_quantity: r.filled_quantity * 10, filled_price: r.filled_price! / 10 };
    });
    vi.setSystemTime(utc("2026-12-02", "15:00"));
    expect((await runTick(env, USER, utc("2026-12-02", "15:00"))).orders).toBeGreaterThan(0);

    const { trades } = await getResults(env, USER, utc("2026-12-02", "15:05"));
    expect(trades!.length).toBeGreaterThan(10);
    // Prices moved a few percent in a day. Counted the old way, each would show a loss of about 90%.
    for (const t of trades!) expect(Math.abs(t.sold / t.paid - 1), t.symbol).toBeLessThan(0.05);
    // The Bot page shows the same total as the Home page.
    const gains = await getGains(env.DB, await getConfig(env.DB, USER), []);
    expect(gains!.realized).toBeCloseTo(trades!.reduce((t, x) => t + x.profit, 0), 1);
  });

  it("says when the broker cannot be asked what is held", async () => {
    const env = newEnv();
    vi.useFakeTimers({ now: utc(FIRST, "14:00"), toFake: ["Date"] });
    await startBot(env, USER, utc(FIRST, "14:00"), false);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
    const held = [{ symbol: "FAKE", quantity: 1, avg_entry_price: 1, current_price: 2 }];
    const simulated = vi.spyOn(MockBroker.prototype, "getPositions").mockResolvedValue(held);
    expect((await getResults(env, USER, utc(FIRST, "14:00"))).holdings).toHaveLength(1);
    await env.DB.prepare(`UPDATE trade_bot_config SET run_broker = 'alpaca'`).run();
    expect((await getResults(env, USER, utc(FIRST, "14:00"))).holdings).toBeNull(); // never invented holdings in a real run
    await env.DB.prepare(`UPDATE trade_bot_config SET run_broker = 'mock'`).run();
    simulated.mockRestore();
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
