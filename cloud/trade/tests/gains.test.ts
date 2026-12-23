import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotStatus, Results } from "../src/web/api";
import { Scorecard } from "../src/web/pages/BotPage";
import { RunResults } from "../src/web/pages/DashboardPage";
import { createApp } from "../src/worker/app";
import { getConfig, runTick, sellOut, startBot } from "../src/worker/lib/bot";
import { createBroker } from "../src/worker/lib/broker";
import { getGains, unrealizedGain } from "../src/worker/lib/gains";
import { MockBroker } from "../src/worker/lib/mock";
import { ensureStockList } from "../src/worker/lib/stocklist";
import type { Env } from "../src/worker/types";
import { testDb } from "./d1";

describe("unrealized gain", () => {
  const held = (quantity: number, avg_entry_price: number, current_price: number | null) => ({ symbol: "A", quantity, avg_entry_price, current_price });

  it("compares what is held with what was paid for it", () => {
    const gain = unrealizedGain([held(10, 100, 103), held(5, 20, 18)])!;
    expect(gain.usd).toBe(20);
    expect(gain.pct).toBeCloseTo((20 / 1100) * 100, 10); // of what was paid, not of the whole account
    expect(unrealizedGain([])).toEqual({ usd: 0, pct: 0 });
  });

  it("is unknown when a price is missing, rather than leaving that stock out", () => {
    expect(unrealizedGain([held(10, 100, 103), held(5, 20, null)])).toBeNull();
  });
});

describe("during a run", () => {
  const USER = "user_trader_001";
  const utc = (day: string, time: string) => new Date(`${day}T${time}:00Z`);
  let env: Env;

  beforeEach(async () => {
    env = { DB: testDb(), APP_ID: "trade", SESSION_TTL_SECONDS: "3600", ALLOW_SIMULATED: "true" } as Env;
    vi.useFakeTimers({ now: utc("2026-12-01", "14:00"), toFake: ["Date"] });
    await ensureStockList(env, utc("2026-12-01", "14:00"));
    await startBot(env, USER, utc("2026-12-01", "14:00"), false);
    await trade("2026-12-01");
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  async function trade(day: string) {
    for (let t = utc(day, "14:00").getTime(); t < utc(day, "22:00").getTime(); t += 300_000) {
      expect((await runTick(env, USER, new Date(t))).error).toBeUndefined();
    }
  }
  const account = async (at: Date) => {
    const broker = await createBroker(env, USER, at);
    return { equity: (await broker.getAccount()).equity!, positions: await broker.getPositions() };
  };
  async function status() {
    const headers = { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" };
    const login = await createApp().request("/api/auth/login", { method: "POST", headers, body: JSON.stringify({ email: "trader@example.com", password: "password123" }) }, env);
    const Cookie = login.headers.get("Set-Cookie")!.split(";")[0]!;
    return (await createApp().request("/api/bot/status", { headers: { Cookie } }, env)).json() as Promise<BotStatus>;
  }

  it("calls none of it profit while nothing has been sold", async () => {
    const at = utc("2026-12-02", "16:00");
    vi.setSystemTime(at);
    const { equity, positions } = await account(at);
    expect(positions.length).toBeGreaterThan(20);
    const { gains } = await status();
    expect(gains!.realized).toBe(0);
    expect(Math.abs(gains!.unrealized!)).toBeGreaterThan(1);
    expect(gains!.unrealized).toBeCloseTo(equity - 100_000, 1);
  });

  it("splits the account's result into the two, across a monthly change and a full sale", async () => {
    const january = "2027-01-04";
    vi.setSystemTime(utc(january, "14:00"));
    await ensureStockList(env, utc(january, "14:00"));
    await trade(january);
    let at = utc(january, "22:00");
    let { equity, positions } = await account(at);
    const middle = (await getGains(env.DB, await getConfig(env.DB, USER), positions))!;
    expect(middle.realized).not.toBe(0);
    expect(positions.length).toBeGreaterThan(0);
    expect(middle.realized! + middle.unrealized!).toBeCloseTo(equity - 100_000, 1);

    await sellOut(env, USER, utc("2027-01-05", "14:30"));
    vi.setSystemTime(utc("2027-01-05", "14:30"));
    await trade("2027-01-05");
    at = utc("2027-01-05", "22:00");
    vi.setSystemTime(at);
    ({ equity, positions } = await account(at));
    expect(positions).toEqual([]);
    const { gains } = await status();
    expect(gains).toMatchObject({ unrealized: 0, unrealized_pct: 0 });
    expect(gains!.realized).toBeCloseTo(equity - 100_000, 1);
  });

  it("shows a stock that could not be sold after the run has ended", async () => {
    const place = MockBroker.prototype.placeOrder;
    const stuck = (await account(utc("2026-12-01", "22:00"))).positions[0]!.symbol;
    vi.spyOn(MockBroker.prototype, "placeOrder").mockImplementation(async function (this: MockBroker, o) {
      if (o.symbol === stuck) return { broker: "mock", broker_order_id: "", status: "rejected", filled_quantity: 0, filled_price: null, message: "halted" };
      return place.call(this, o);
    });
    vi.setSystemTime(utc("2026-12-02", "14:30"));
    await sellOut(env, USER, utc("2026-12-02", "14:30"));
    await trade("2026-12-02");
    vi.setSystemTime(utc("2026-12-03", "16:00"));
    const { positions } = await account(utc("2026-12-03", "16:00"));
    expect(positions.map((p) => p.symbol)).toEqual([stuck]);
    const { gains, scorecard } = await status();
    expect(gains!.unrealized).toBeCloseTo(unrealizedGain(positions)!.usd, 1);
    expect(gains!.unrealized).not.toBe(0);
    const final = await env.DB.prepare("SELECT value FROM strategy_days ORDER BY day DESC LIMIT 1").first<{ value: number }>();
    expect(scorecard!.value).toBe(final?.value ?? 100_000); // the final value, not today's
  });

  it("still serves the page, without an unrealized gain, when the broker does not answer", async () => {
    vi.spyOn(MockBroker.prototype, "getPositions").mockRejectedValue(new Error("down"));
    expect(await status()).toMatchObject({ config: { enabled: 1 }, gains: { unrealized: null, unrealized_pct: null, realized: 0 } });
  });

  it("counts only this run and this broker, and gives no total when a sale's cost is unknown", async () => {
    const insert = (broker: string, at: number, cost: number | null = 400) => env.DB.prepare(
      `INSERT INTO trade_orders (id, user_id, symbol, side, order_type, quantity, status, broker, source, filled_quantity, filled_price, held_before, cost_before, created_at)
       VALUES (?, ?, 'OLD', 'sell', 'limit', 1, 'filled', ?, 'bot', 1, 500, 1, ?, ?)`,
    ).bind(`o-${broker}-${at}`, USER, broker, cost, at).run();
    const config = await getConfig(env.DB, USER);
    await insert("mock", config.run_started_at! - 1);
    await insert("alpaca", config.run_started_at! + 1);
    expect(await getGains(env.DB, config, [])).toMatchObject({ realized: 0 });
    await insert("mock", config.run_started_at! + 1);
    expect(await getGains(env.DB, config, [])).toMatchObject({ realized: 100 });
    await insert("mock", config.run_started_at! + 2, null);
    expect(await getGains(env.DB, config, [])).toMatchObject({ realized: null });
  });
});

describe("the scorecard on the Bot page", () => {
  const card: NonNullable<BotStatus["scorecard"]> = {
    started_at: 1_797_865_200, risk: "moderate", capital: 100_000, value: 100_300, last_day: null, close_pct: null, spy_pct: null, list_pct: null,
    ahead_of_spy: null, max_drawdown_pct: 0, trading_days: 0, normal: null, past_test: { per_year_pct: 16.7, worst_drop_pct: 37.4 }, change: null,
  };
  const stats = (gains: BotStatus["gains"]) => {
    const html = renderToStaticMarkup(createElement(Scorecard, { card, gains }));
    return Object.fromEntries([...html.matchAll(/<div class="stat"><span class="muted">(.*?)<\/span><strong(?: class="(\w+)")?>(.*?)<\/strong>/g)].map((m) => [m[1], [m[3], m[2]]]));
  };

  it("shows the two figures under their own names, and nothing called just Profit", () => {
    const shown = stats({ unrealized: 300, unrealized_pct: 0.423, realized: 0 });
    expect(shown).toMatchObject({ "Unrealized gain": ["$300.00 (+0.42%)", "gain"], "Realized profit": ["$0.00", undefined] });
    expect(Object.keys(shown)).toEqual(["Value now", "Unrealized gain", "Realized profit", "Largest fall"]);
  });

  it("shows losses as losses, and a dash for what is not known", () => {
    expect(stats({ unrealized: -12.5, unrealized_pct: -0.1, realized: -3 })).toMatchObject({ "Unrealized gain": ["−$12.50 (−0.10%)", "loss"], "Realized profit": ["−$3.00", "loss"] });
    expect(stats({ unrealized: null, unrealized_pct: null, realized: null })).toMatchObject({ "Unrealized gain": ["—", undefined], "Realized profit": ["—", undefined] });
  });
});

describe("the Home page", () => {
  const data: Results = {
    run: { started_day: "2026-12-21", capital: 100_000, simulated: false },
    days: [{ day: "2026-12-21", value: 100_300, spy_pct: 0.1, list_pct: 0.1 }],
    trades: [{ day: "2026-12-21", symbol: "AAA", quantity: 1, paid: 10, sold: 12, profit: 2 }],
    sales_left_out: 0,
    holdings: [{ symbol: "BBB", quantity: 10, paid: 10, price: 13 }],
    forecasts: [],
  };
  const page = (over: Partial<Results> = {}) => renderToStaticMarkup(createElement(RunResults, { data: { ...data, ...over } }));

  it("calls only the result of sales a profit", () => {
    const html = page();
    expect(html).not.toMatch(/>Profit</);
    expect(html).toMatch(/<span class="muted">Change in value<\/span><strong class="gain">\+\$300\.00/);
    expect(html).toContain("<th>Change in value</th>");
    expect(html).toContain("Realized profit in this period: +$2.00. A few");
    expect(html).toContain("Unrealized gain: +$30.00 against what was paid");
  });

  it("says what its totals leave out", () => {
    expect(page()).not.toContain("left out");
    const html = page({ sales_left_out: 2, holdings: [...data.holdings!, { symbol: "CCC", quantity: 1, paid: 5, price: null }] });
    expect(html).toContain("2 sales in this run left out");
    expect(html).toContain("Realized profit in this period: +$2.00, without the sales left out below.");
    expect(html).toContain("1 without a price left out");
  });
});
