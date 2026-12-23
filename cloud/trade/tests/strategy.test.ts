import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/worker/app";
import { getConfig, getScorecard, keepStocks, runAllBots, runTick, sellOut, startBot, stopBot } from "../src/worker/lib/bot";
import { createBroker, type Quote } from "../src/worker/lib/broker";
import { changeMail, emailChanges } from "../src/worker/lib/changes";
import { mailHtml } from "../src/worker/lib/email";
import { MockBroker } from "../src/worker/lib/mock";
import { nextDrawdown, recordDay } from "../src/worker/lib/scorecard";
import { ensureStockList, type ListItem } from "../src/worker/lib/stocklist";
import { makePlan, normalRange, targetWeights, type PlanLine } from "../src/worker/lib/strategy";
import type { Env } from "../src/worker/types";
import { testDb } from "./d1";

const USER = "user_trader_001";
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

/** 100 stocks: the first 20 are the strongest, the even ones are rising. */
const items: ListItem[] = Array.from({ length: 100 }, (_, i) => ({
  rank: i + 1, symbol: `S${i}`, name: `Company ${i}`, fractionable: i !== 5, dollars_traded: 1e9, momentum: 1 - i / 100,
  momentum_rank: i + 1, close: i % 2 ? 90 : 110, average_200: 100,
}));
const quotes = (price = 100, spread = 0.02): Record<string, Quote> =>
  Object.fromEntries(items.map((x) => [x.symbol, { bid: price - spread / 2, ask: price + spread / 2, at: 0 }]));
const sum = (m: Map<string, { weight: number }>) => [...m.values()].reduce((t, x) => t + x.weight, 0);

describe("what the strategy holds", () => {
  it("splits the money by risk profile", () => {
    const conservative = targetWeights(items, "conservative", 1);
    expect(conservative.size).toBe(50);
    expect(sum(conservative)).toBeCloseTo(0.5 * 0.99, 10); // half the list is falling, so half stays in cash
    const aggressive = targetWeights(items, "aggressive", 1);
    expect([...aggressive.keys()]).toEqual(items.slice(0, 20).map((x) => x.symbol));
    expect(aggressive.get("S3")!.weight).toBeCloseTo(0.05 * 0.99, 10);
    const moderate = targetWeights(items, "moderate", 1);
    expect(moderate.get("S0")).toEqual({ weight: (0.025 + 0.005) * 0.99, reason: "number 1 for strength, above its 200-day average" });
    expect(moderate.get("S1")!.weight).toBeCloseTo(0.025 * 0.99, 10); // strong but falling
    expect(moderate.get("S30")!.weight).toBeCloseTo(0.005 * 0.99, 10);
    expect(moderate.has("S31")).toBe(false);
    expect(sum(moderate)).toBeLessThanOrEqual(0.99);
  });

  it("never puts more in one stock than the profile allows", () => {
    for (const x of targetWeights(items, "aggressive", 0.02).values()) expect(x.weight).toBeLessThanOrEqual(0.02);
  });

  const plan = (held: Record<string, number> = {}, q = quotes()) =>
    new Map(makePlan({ items, targets: targetWeights(items, "aggressive", 1), held: new Map(Object.entries(held)), quotes: q, value: 100_000 })
      .map((l) => [l.symbol, l]));

  it("works out share counts, whole where parts are not allowed", () => {
    expect(plan().get("S0")).toMatchObject({ action: "buy", quantity: 49.5 });
    expect(plan().get("S5")).toMatchObject({ action: "buy", quantity: 49 });
    expect(plan().get("S50")).toMatchObject({ action: "skip", quantity: 0 });
    expect(plan().size).toBe(100);
  });

  it("sells what it should no longer hold, trims, and leaves near-misses alone", () => {
    const p = plan({ OLD: 3, S50: 2, S0: 100, S1: 48 });
    expect(p.get("OLD")).toMatchObject({ action: "sell", quantity: 0, reason: "no longer on the list" });
    expect(p.get("S50")).toMatchObject({ action: "sell", quantity: 0 });
    expect(p.get("S0")).toMatchObject({ action: "sell", quantity: 49.5 });
    expect(p.get("S1")).toMatchObject({ action: "hold", quantity: 48 });
  });

  it("does not plan a trade without a price, and keeps what it has", () => {
    const { S0: _, ...missing } = quotes();
    expect(plan({ S0: 10 }, missing).get("S0")).toMatchObject({ action: "hold", quantity: 10 });
  });

  it("gives a wider normal range for more days and more risk", () => {
    const width = (r: Parameters<typeof normalRange>[0], d: number) => { const n = normalRange(r, d); return n.high_pct - n.low_pct; };
    expect(width("moderate", 252)).toBeGreaterThan(width("moderate", 21));
    expect(width("aggressive", 21)).toBeGreaterThan(width("conservative", 21));
    // Close to what the test on past prices showed for a year: 5% of years below about -22%.
    expect(normalRange("moderate", 252).low_pct).toBeCloseTo(-23.3, 0);
  });

  it("measures the largest fall from a high", () => {
    let d = { peak: 100, max_drawdown_pct: 0 };
    for (const v of [110, 99, 120, 114]) d = nextDrawdown(d, v);
    expect(d.peak).toBe(120);
    expect(d.max_drawdown_pct).toBeCloseTo(10, 10);
  });
});

describe("running it on the simulated broker", () => {
  // Tuesday 1 December 2026. 10 AM in New York is 15:00 UTC.
  const FIRST = "2026-12-01";
  const utc = (day: string, time: string) => new Date(`${day}T${time}:00Z`);
  let env: Env;
  const all = async <T = any>(sql: string) => (await env.DB.prepare(sql).all<T>()).results;
  const holdings = async (at: Date) => (await createBroker(env, USER, at)).getPositions();

  beforeEach(async () => {
    env = { DB: testDb(), APP_ID: "trade", SESSION_TTL_SECONDS: "3600", ALLOW_SIMULATED: "true" } as Env;
    vi.useFakeTimers({ now: utc(FIRST, "14:00"), toFake: ["Date"] });
    await ensureStockList(env, utc(FIRST, "14:00"));
    expect(await startBot(env, USER, utc(FIRST, "14:00"), false)).toEqual({ ok: true });
  });

  /** Every 5-minute check from 9 AM to 5 PM New York time, then the scorecard entry. */
  async function tradingDay(day: string, from = "14:00") {
    for (let t = utc(day, from).getTime(); t < utc(day, "22:00").getTime(); t += 300_000) {
      const r = await runTick(env, USER, new Date(t));
      expect(r.error).toBeUndefined();
    }
    return recordDay(env, utc(day, "21:37"));
  }

  it("buys the month's portfolio on the first day, without borrowing", async () => {
    expect(await tradingDay(FIRST)).toBe(`recorded ${FIRST}`);
    const [change] = await all("SELECT as_of, trade_day, status, note, plan_json FROM strategy_changes");
    expect(change).toMatchObject({ as_of: "2026-11", trade_day: FIRST, status: "done", note: null });
    const plan = (JSON.parse(change.plan_json) as PlanLine[]).filter((l) => l.action === "buy");
    const held = new Map((await holdings(utc(FIRST, "21:37"))).map((p) => [p.symbol, p.quantity]));
    expect(held.size).toBe(plan.length);
    for (const l of plan) expect(held.get(l.symbol)).toBeCloseTo(l.quantity, 6);

    const orders = await all("SELECT side, status, order_type, session, created_at FROM trade_orders");
    expect(orders.every((o) => o.side === "buy" && o.status === "filled" && o.order_type === "limit" && o.session === "regular")).toBe(true);
    expect(Math.min(...orders.map((o) => o.created_at))).toBe(utc(FIRST, "15:00").getTime() / 1000);
    const account = await (await createBroker(env, USER, utc(FIRST, "21:00"))).getAccount();
    expect(account.cash).toBeGreaterThan(0);
  });

  it("does nothing more until the next month, then sells before it buys", async () => {
    await tradingDay(FIRST);
    const before = (await all("SELECT id FROM trade_orders")).length;
    await tradingDay("2026-12-02");
    await tradingDay("2026-12-31");
    expect(await all("SELECT id FROM trade_orders")).toHaveLength(before);

    const january = "2027-01-04";
    vi.setSystemTime(utc(january, "14:00"));
    await ensureStockList(env, utc(january, "14:00"));
    await tradingDay(january);
    const orders = (await all("SELECT side, created_at, status FROM trade_orders ORDER BY rowid")).slice(before);
    const sides = orders.map((o) => o.side);
    expect(sides).toContain("sell");
    expect(sides).toContain("buy");
    expect(sides.lastIndexOf("sell")).toBeLessThan(sides.indexOf("buy"));
    expect((await all("SELECT as_of, status FROM strategy_changes ORDER BY as_of")).map((c) => `${c.as_of} ${c.status}`))
      .toEqual(["2026-11 done", "2026-12 done"]);
  });

  it("runs a whole year without errors, borrowing or drifting from its plan", async () => {
    const days: string[] = [];
    for (let t = utc(FIRST, "12:00").getTime(); t < utc("2027-12-01", "12:00").getTime(); t += 86_400_000) {
      const d = new Date(t);
      if (![0, 6].includes(d.getUTCDay())) days.push(d.toISOString().slice(0, 10));
    }
    let month = "";
    for (const d of days) {
      vi.setSystemTime(utc(d, "13:30"));
      const first = d.slice(0, 7) !== month;
      month = d.slice(0, 7);
      if (first) await ensureStockList(env, utc(d, "13:30"));
      // Trading days in full, other days one check: nothing happens on them.
      for (let t = utc(d, "15:00").getTime(); t < utc(d, first ? "18:00" : "15:05").getTime(); t += 300_000) {
        const r = await runTick(env, USER, new Date(t));
        expect(r.error, d).toBeUndefined();
      }
      if (first) {
        const account = await (await createBroker(env, USER, utc(d, "18:00"))).getAccount();
        expect(account.cash, d).toBeGreaterThanOrEqual(0);
      }
      await recordDay(env, utc(d, "21:37"));
    }
    const changes = await all("SELECT as_of, status, note FROM strategy_changes");
    expect(changes).toHaveLength(12);
    expect(changes.every((c) => c.status === "done" && c.note === null)).toBe(true);
    const card = (await getScorecard(env.DB, await getConfig(env.DB, USER), null))!;
    expect(card.trading_days).toBe(days.length);
    expect(card.max_drawdown_pct).toBeGreaterThan(0);
    for (const v of [card.close_pct, card.spy_pct, card.list_pct]) expect(Number.isFinite(v)).toBe(true);
    expect((await all("SELECT COUNT(*) AS n FROM trade_orders WHERE status NOT IN ('filled')"))[0].n).toBe(0);
  }, 60_000);

  it("finishes the plan after refusals, partial fills and orders that do not fill", async () => {
    const real = MockBroker.prototype.placeOrder;
    let n = 0;
    let refused = "";
    vi.spyOn(MockBroker.prototype, "placeOrder").mockImplementation(async function (this: MockBroker, o) {
      n += 1;
      if (n === 1) refused = o.symbol;
      if (o.symbol === refused) return { broker: "mock", broker_order_id: "", status: "rejected", filled_quantity: 0, filled_price: null, message: "not allowed" };
      // Every fourth order fills only in part, then is closed.
      const r = await real.call(this, n % 4 ? o : { ...o, quantity: Math.round(o.quantity * 400) / 1000 });
      return n % 4 ? r : { ...r, status: "cancelled" };
    });
    await tradingDay(FIRST);
    const [change] = await all("SELECT status, note, plan_json FROM strategy_changes");
    expect(change.status).toBe("done");
    expect(change.note).toBe(`1 not finished. ${refused}: not allowed`);
    expect((await all(`SELECT id FROM trade_orders WHERE symbol = '${refused}'`)).length).toBe(5); // then it gives up
    const held = new Map((await holdings(utc(FIRST, "21:37"))).map((p) => [p.symbol, p.quantity]));
    for (const l of (JSON.parse(change.plan_json) as PlanLine[]).filter((x) => x.action === "buy" && x.symbol !== refused)) {
      expect(Math.abs(held.get(l.symbol)! - l.quantity) * l.price!, l.symbol).toBeLessThan(2);
    }
  });

  it("waits for a fair price, then gives up on buying but not on selling", async () => {
    const real = MockBroker.prototype.getQuotes;
    let wideUntil = utc(FIRST, "16:00").getTime();
    let clock = 0;
    let stuck = "";
    vi.spyOn(MockBroker.prototype, "getQuotes").mockImplementation(async function (this: MockBroker, symbols) {
      const q = await real.call(this, symbols);
      stuck ||= symbols.find((s) => s !== "SPY") ?? "";
      for (const s of symbols) {
        if (s !== "SPY" && (clock < wideUntil || s === stuck)) q[s] = { ...q[s]!, bid: q[s]!.bid * 0.98 };
      }
      return q;
    });
    const until = async (day: string, from: string, to: string) => {
      for (clock = utc(day, from).getTime(); clock < utc(day, to).getTime(); clock += 300_000) await runTick(env, USER, new Date(clock));
    };
    await until(FIRST, "15:00", "16:00");
    expect(await all("SELECT id FROM trade_orders")).toHaveLength(0);
    const planned = (JSON.parse((await all("SELECT plan_json FROM strategy_changes"))[0].plan_json) as PlanLine[]).filter((l) => l.action === "buy");
    stuck = planned[0]!.symbol;
    await until(FIRST, "16:00", "17:30");
    expect((await all("SELECT status, note FROM strategy_changes"))[0])
      .toEqual({ status: "done", note: `1 not finished. ${stuck}: the gap between buying and selling prices stayed too wide` });
    expect(await holdings(utc(FIRST, "17:30"))).toHaveLength(planned.length - 1);

    wideUntil = Infinity;
    await sellOut(env, USER, utc("2026-12-02", "14:30"));
    await until("2026-12-02", "15:00", "16:55");
    expect(await holdings(utc("2026-12-02", "16:55"))).toHaveLength(planned.length - 1);
    await until("2026-12-02", "16:55", "18:00");
    expect((await getConfig(env.DB, USER)).enabled).toBe(0);
  });

  it("compares the run with SPY and the whole list, month after month", async () => {
    await tradingDay(FIRST);
    const prices = (spy: number, stocks: number) => ({
      name: "mock", getStocks: async () => [], getDollarsTraded: async () => ({}),
      getCloses: async (symbols: string[], from: string, to: string) =>
        Object.fromEntries(symbols.map((s) => [s, [{ date: from, close: 100 }, { date: to, close: 100 * (s === "SPY" ? spy : stocks) }]])),
    });
    const start = (await getConfig(env.DB, USER)).run_start_spy!;
    await recordDay(env, utc("2026-12-02", "21:37"), prices(start / 100, 1.1));
    const last = async () => (await all("SELECT day, spy_pct, list_pct FROM strategy_days ORDER BY day")).at(-1);
    const [first] = await all("SELECT list_pct FROM strategy_days");
    expect(first.list_pct).not.toBe(0); // from the price when planned to that day's close
    expect((await last()).list_pct).toBeCloseTo(((1 + first.list_pct / 100) * 1.1 - 1) * 100, 8);
    expect((await last()).spy_pct).toBeCloseTo(0, 8);

    vi.setSystemTime(utc("2027-01-04", "14:00"));
    await ensureStockList(env, utc("2027-01-04", "14:00"));
    await runTick(env, USER, utc("2027-01-04", "15:00"));
    // The new list is measured from the last day on record, so nothing in between is lost.
    const asked: string[] = [];
    const january = prices((start / 100) * 1.02, 1.1);
    await recordDay(env, utc("2027-01-05", "21:37"), { ...january, getCloses: async (s: string[], from: string, to: string) => { asked.push(from); return january.getCloses(s, from, to); } });
    expect(asked).toEqual(["2026-12-02"]);
    expect((await last()).list_pct).toBeCloseTo(((1 + first.list_pct / 100) * 1.1 * 1.1 - 1) * 100, 8);
    expect((await last()).spy_pct).toBeCloseTo(2, 8);
  });

  it("sends nothing after the kill switch, and carries on when resumed", async () => {
    await runTick(env, USER, utc(FIRST, "15:00"));
    const sent = (await all("SELECT id FROM trade_orders")).length;
    expect(sent).toBe(40);
    await stopBot(env, USER, utc(FIRST, "15:01"));
    expect((await runTick(env, USER, utc(FIRST, "15:05"))).note).toBe("stopped");
    expect(await all("SELECT id FROM trade_orders")).toHaveLength(sent);
    expect(await startBot(env, USER, utc(FIRST, "15:10"), false)).toEqual({ ok: true });
    await tradingDay(FIRST, "15:10");
    expect((await all("SELECT status FROM strategy_changes"))[0].status).toBe("done");
  });

  it("trades only between 10 AM and 15 minutes before the close, on trading days", async () => {
    for (const [d, time] of [[FIRST, "14:55"], [FIRST, "20:45"], [FIRST, "01:00"], ["2026-12-05", "16:00"]] as const) {
      expect((await runTick(env, USER, utc(d, time))).note, `${d} ${time}`).toBe("outside trading hours");
    }
    expect(await all("SELECT id FROM strategy_changes")).toHaveLength(0);
  });

  it("raises an error instead of trading on an old list", async () => {
    const r = await runTick(env, USER, utc("2027-01-04", "15:00"));
    expect(r.error).toMatch(/stock list for 2026-12 is not ready/);
    expect(await all("SELECT id FROM trade_orders")).toHaveLength(0);
  });

  it("sells everything on request, turns itself off, and keeps the final result", async () => {
    await tradingDay(FIRST);
    expect(await sellOut(env, USER, utc("2026-12-02", "14:30"))).toEqual({ ok: true });
    await tradingDay("2026-12-02");
    expect(await holdings(utc("2026-12-02", "21:37"))).toEqual([]);
    expect(await getConfig(env.DB, USER)).toMatchObject({ enabled: 0, selling_out: 0 });
    expect((await all("SELECT day, holdings FROM strategy_days ORDER BY day")).at(-1)).toEqual({ day: "2026-12-02", holdings: 0 });
    expect(await recordDay(env, utc("2026-12-03", "21:37"))).toBe("nothing to record");
    expect(await startBot(env, USER, utc("2026-12-03", "15:00"), false)).toEqual({ ok: false, error: "This run has ended. Start a new run instead" });
    expect(await sellOut(env, USER, utc("2026-12-03", "15:00"))).toMatchObject({ ok: false });
    expect(await startBot(env, USER, utc("2026-12-03", "15:00"), true)).toEqual({ ok: true });
  });

  it("keeps selling after Stop and Start, and buys back only when asked to keep the stocks", async () => {
    await tradingDay(FIRST);
    const before = (await holdings(utc(FIRST, "21:00"))).length;
    expect(await keepStocks(env, USER, utc(FIRST, "21:00"))).toMatchObject({ ok: false });
    await sellOut(env, USER, utc("2026-12-02", "14:30"));
    await runTick(env, USER, utc("2026-12-02", "15:00"));
    await stopBot(env, USER, utc("2026-12-02", "15:01"));
    const partWay = (await holdings(utc("2026-12-02", "15:02"))).length;
    expect(partWay).toBeLessThan(before);
    expect(partWay).toBeGreaterThan(0);
    expect(await startBot(env, USER, utc("2026-12-02", "15:05"), false)).toEqual({ ok: true });
    expect(await getConfig(env.DB, USER)).toMatchObject({ enabled: 1, selling_out: 1 });

    expect(await keepStocks(env, USER, utc("2026-12-02", "15:06"))).toEqual({ ok: true });
    await tradingDay("2026-12-02", "15:10");
    expect((await holdings(utc("2026-12-02", "21:00"))).length).toBe(before);
    expect((await getConfig(env.DB, USER)).enabled).toBe(1);

    await sellOut(env, USER, utc("2026-12-03", "14:30"));
    await runTick(env, USER, utc("2026-12-03", "15:00"));
    await stopBot(env, USER, utc("2026-12-03", "15:01"));
    await startBot(env, USER, utc("2026-12-03", "15:05"), false);
    await tradingDay("2026-12-03", "15:05");
    expect(await holdings(utc("2026-12-03", "21:00"))).toEqual([]);
    expect((await getConfig(env.DB, USER)).enabled).toBe(0);
  });

  it("does not let a run of the earlier strategy trade", async () => {
    await tradingDay(FIRST);
    await env.DB.prepare("UPDATE trade_bot_config SET run_capital = NULL, run_risk = NULL").run();
    const before = (await all("SELECT id FROM trade_orders")).length;
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.setSystemTime(utc("2027-01-04", "14:00"));
    await ensureStockList(env, utc("2027-01-04", "14:00"));
    await runAllBots(env, utc("2027-01-04", "15:00"));
    expect((await runTick(env, USER, utc("2027-01-04", "15:00"))).note).toBe("no run");
    expect(await all("SELECT id FROM trade_orders")).toHaveLength(before);
  });

  it("drops an unfinished plan when the next month begins", async () => {
    await runTick(env, USER, utc(FIRST, "15:00"));
    await stopBot(env, USER, utc(FIRST, "15:01"));
    vi.setSystemTime(utc("2027-01-04", "14:00"));
    await ensureStockList(env, utc("2027-01-04", "14:00"));
    await startBot(env, USER, utc("2027-01-04", "14:30"), false);
    await tradingDay("2027-01-04");
    expect(await all("SELECT as_of, status, note FROM strategy_changes ORDER BY as_of")).toEqual([
      { as_of: "2026-11", status: "done", note: "Not finished before the next change" },
      { as_of: "2026-12", status: "done", note: null },
    ]);
  });

  it("does not count orders cancelled by Stop as failed tries", async () => {
    const real = MockBroker.prototype.placeOrder;
    let unlucky = "";
    const spy = vi.spyOn(MockBroker.prototype, "placeOrder").mockImplementation(async function (this: MockBroker, o) {
      unlucky ||= o.symbol;
      if (o.symbol !== unlucky) return real.call(this, o);
      return { broker: "mock", broker_order_id: "x", status: "cancelled", filled_quantity: 0, filled_price: null };
    });
    for (let i = 0; i < 7; i++) {
      await runTick(env, USER, utc(FIRST, `15:${String(i * 8).padStart(2, "0")}`));
      await stopBot(env, USER, utc(FIRST, `15:${String(i * 8 + 1).padStart(2, "0")}`));
      await startBot(env, USER, utc(FIRST, `15:${String(i * 8 + 2).padStart(2, "0")}`), false);
    }
    expect((await all(`SELECT id FROM trade_orders WHERE symbol = '${unlucky}'`)).length).toBeGreaterThan(5);
    spy.mockImplementation(real);
    await tradingDay(FIRST, "16:00");
    expect((await all("SELECT status, note FROM strategy_changes"))[0]).toEqual({ status: "done", note: null });
  });

  describe("the email after a change", () => {
    let sent: any[];
    let mailWorks: boolean;
    beforeEach(() => {
      sent = [];
      mailWorks = true;
      env.REVIEW_EMAIL = { send: async (m: any) => { if (!mailWorks) throw new Error("mail is down"); sent.push(m); } } as unknown as SendEmail;
      env.REVIEW_EMAIL_FROM = "bot@example.com";
    });

    it("goes once when the change is finished, with what was really traded", async () => {
      await runTick(env, USER, utc(FIRST, "15:00"));
      expect(await emailChanges(env, utc(FIRST, "15:02"))).toBe("nothing to send"); // still buying
      await tradingDay(FIRST, "15:05");
      expect(await emailChanges(env, utc(FIRST, "16:07"))).toBe("1 sent");
      expect(await emailChanges(env, utc(FIRST, "16:22"))).toBe("nothing to send");
      const held = await holdings(utc(FIRST, "16:07"));
      expect(sent[0]).toMatchObject({ to: "trader@example.com", subject: `Bought ${held.length}, sold 0 · Agent Green (simulated)` });
      expect(sent[0].text).toContain(`Now holding ${held.length} stocks`);
      const [{ usd }] = await all("SELECT SUM(filled_quantity * filled_price) AS usd FROM trade_orders");
      expect(sent[0].text).toContain(`Bought: ${held.length} for $${Math.floor(usd).toLocaleString("en-US")}`);
      expect(sent[0].html).toContain("background:#1f7048");
    });

    it("says what did not go through, as text, and marks it red", () => {
      const m = changeMail(
        { broker: "alpaca", as_of: "2026-12", finished_at: utc("2027-01-04", "16:00").getTime() / 1000, note: "1 not finished. ABC: <b>halted</b>" },
        { bought: 1, bought_usd: 2475.4, sold: 12, sold_usd: 30_000, holdings: 60, cash: 34_670.12 },
      );
      expect(m).toMatchObject({ subject: "Bought 1, sold 12, with problems · Agent Green", tone: "bad", when: "Mon, Jan 4", big: "Now holding 60 stocks", warning: undefined });
      expect(m.stats).toEqual([["Bought", "1 for $2,475"], ["Sold", "12 for $30,000"], ["Cash left", "$34,670"]]);
      expect(mailHtml(m, null)).toContain("&lt;b&gt;halted&lt;/b&gt;");
    });

    it("tries again when mail is down, reports a sell-out, and skips old or other runs", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      await tradingDay(FIRST);
      mailWorks = false;
      expect(await emailChanges(env, utc(FIRST, "21:37"))).toBe("nothing to send");
      mailWorks = true;
      expect(await emailChanges(env, utc(FIRST, "21:52"))).toBe("1 sent");
      await sellOut(env, USER, utc("2026-12-02", "14:30"));
      await tradingDay("2026-12-02");
      expect(await emailChanges(env, utc("2026-12-04", "16:07"))).toBe("nothing to send"); // too late to be news
      expect(await emailChanges(env, utc("2026-12-02", "16:07"))).toBe("1 sent");
      expect(sent[1].subject).toMatch(/^Everything sold/);
      expect(sent[1].text).toContain("has turned itself off");
      await env.DB.prepare("UPDATE strategy_changes SET emailed_at = NULL").run();
      await startBot(env, USER, utc("2026-12-02", "21:30"), true);
      expect(await emailChanges(env, utc("2026-12-02", "21:37"))).toBe("nothing to send"); // the earlier run's
    });

    it("sends nothing when email is not set up", async () => {
      env.REVIEW_EMAIL_FROM = undefined;
      await tradingDay(FIRST);
      expect(await emailChanges(env, utc(FIRST, "21:37"))).toBe("nothing to send");
      expect((await all("SELECT emailed_at FROM strategy_changes"))[0].emailed_at).toBeNull();
    });
  });

  it("refuses an oversized order or an endless stream, even when the plan asks for them, but never a sale", async () => {
    await runTick(env, USER, utc(FIRST, "15:00"));
    const [{ plan_json }] = await all("SELECT plan_json FROM strategy_changes");
    const plan = JSON.parse(plan_json) as PlanLine[];
    const late = plan.filter((l) => l.action === "buy").at(-1)!;
    late.quantity *= 100; // as if the strategy had a bug
    await env.DB.prepare("UPDATE strategy_changes SET plan_json = ?").bind(JSON.stringify(plan)).run();
    await tradingDay(FIRST, "15:05");
    expect((await all("SELECT note FROM strategy_changes"))[0].note).toBe(`1 not finished. ${late.symbol}: over the limit for one stock`);
    expect((await holdings(utc(FIRST, "21:00"))).map((p) => p.symbol)).not.toContain(late.symbol);

    // 250 purchases already today: nothing more is bought, and everything can still be sold.
    for (let i = 0; i < 250; i++) {
      await env.DB.prepare(
        `INSERT INTO trade_orders (id, user_id, symbol, side, order_type, quantity, status, broker, source, created_at, updated_at)
         VALUES (?, ?, 'ZZZ', 'buy', 'limit', 1, 'cancelled', 'mock', 'bot', ?, 0)`,
      ).bind(`x${i}`, USER, utc("2026-12-02", "14:00").getTime() / 1000).run();
    }
    await sellOut(env, USER, utc("2026-12-02", "14:30"));
    await tradingDay("2026-12-02");
    expect(await holdings(utc("2026-12-02", "21:00"))).toEqual([]);
    await startBot(env, USER, utc("2026-12-02", "21:30"), true);
    await env.DB.prepare("UPDATE trade_orders SET created_at = ? WHERE symbol = 'ZZZ'").bind(utc("2026-12-03", "14:00").getTime() / 1000).run();
    const before = (await all("SELECT id FROM trade_orders")).length;
    await tradingDay("2026-12-03");
    expect(await all("SELECT id FROM trade_orders")).toHaveLength(before);
  });

  it("treats an old price as no price", async () => {
    const real = MockBroker.prototype.getQuotes;
    vi.spyOn(MockBroker.prototype, "getQuotes").mockImplementation(async function (this: MockBroker, symbols) {
      const q = await real.call(this, symbols);
      for (const s of symbols) if (s !== "SPY") q[s] = { ...q[s]!, at: q[s]!.at - 2 * 3600_000 };
      return q;
    });
    // Planning waits for prices until noon in New York, so a short gap does not cost a stock its month.
    expect((await runTick(env, USER, utc(FIRST, "16:55"))).note).toMatch(/^waiting for a price for/);
    expect(await all("SELECT id FROM strategy_changes")).toHaveLength(0);
    await runTick(env, USER, utc(FIRST, "17:00"));
    expect(await all("SELECT id FROM trade_orders")).toHaveLength(0);
    expect((await all("SELECT reason FROM trade_decisions WHERE reason LIKE '%no price to trade at%'")).length).toBeGreaterThan(50);
  });

  it("can try again to sell what could not be sold, and only for the person whose run it is", async () => {
    await tradingDay(FIRST);
    const spy = vi.spyOn(MockBroker.prototype, "placeOrder").mockImplementation(async () => (
      { broker: "mock", broker_order_id: "", status: "rejected", filled_quantity: 0, filled_price: null, message: "halted" }));
    expect(await sellOut(env, "user_noaccess_001", utc("2026-12-02", "14:30"))).toMatchObject({ ok: false, error: expect.stringMatching(/Another user/) });
    await sellOut(env, USER, utc("2026-12-02", "14:30"));
    await tradingDay("2026-12-02");
    expect((await getConfig(env.DB, USER)).enabled).toBe(0);
    expect((await holdings(utc("2026-12-02", "21:00"))).length).toBeGreaterThan(0);
    spy.mockRestore();
    expect(await sellOut(env, USER, utc("2026-12-03", "14:30"))).toEqual({ ok: true });
    await tradingDay("2026-12-03");
    expect(await holdings(utc("2026-12-03", "21:00"))).toEqual([]);
  });

  it("starts a new run only with an empty account, using the profile at that moment", async () => {
    await env.DB.prepare(
      `INSERT OR REPLACE INTO trade_profiles (user_id, risk_tolerance, max_position_pct, stop_loss_pct, take_profit_pct, portfolio_value, created_at, updated_at)
       VALUES (?, 'aggressive', 0.03, 0, 0, 20000, 0, 0)`,
    ).bind(USER).run();
    await tradingDay(FIRST); // the running one keeps its own settings
    expect(await getConfig(env.DB, USER)).toMatchObject({ run_risk: "moderate", run_capital: 100_000 });
    await stopBot(env, USER, utc("2026-12-02", "15:00"));
    expect(await startBot(env, USER, utc("2026-12-02", "15:00"), true)).toMatchObject({ ok: false, error: expect.stringMatching(/needs an empty account. It holds/) });
    await sellOut(env, USER, utc("2026-12-02", "15:00"));
    await tradingDay("2026-12-02", "15:05");
    expect(await startBot(env, USER, utc("2026-12-03", "14:00"), true)).toEqual({ ok: true });
    await tradingDay("2026-12-03");
    const held = await holdings(utc("2026-12-03", "21:00"));
    expect(held).toHaveLength(20);
    const invested = held.reduce((t, p) => t + p.quantity * p.avg_entry_price, 0);
    expect(invested).toBeLessThan(20_000 * 0.03 * 20); // 3% in each of 20, not the whole account
  });

  it("serves the page, and stops two people trading one account", async () => {
    const login = await createApp().request("/api/auth/login", {
      method: "POST", headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" }, body: JSON.stringify({ email: "trader@example.com", password: "password123" }),
    }, env);
    const Cookie = login.headers.get("Set-Cookie")!.split(";")[0]!;
    const status: any = await (await createApp().request("/api/bot/status", { headers: { Cookie } }, env)).json();
    expect(status).toMatchObject({ broker: "mock", config: { enabled: 1 }, scorecard: { risk: "moderate", value: 100_000, last_day: null } });
    const put = (body: object) => createApp().request("/api/profile", { method: "PUT", headers: { Cookie, "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" }, body: JSON.stringify(body) }, env);
    expect((await put({ max_position_pct: 10 })).status).toBe(400);
    expect((await put({ portfolio_value: 5 })).status).toBe(400);
    expect((await put({ risk_tolerance: "aggressive", max_position_pct: 0.05, portfolio_value: 50_000 })).status).toBe(200);
    expect(await startBot(env, "user_noaccess_001", utc(FIRST, "15:00"), false)).toMatchObject({ ok: false });
  });

  it("skips a check while another is running, and refuses to carry a run to another broker", async () => {
    await env.DB.prepare("UPDATE trade_bot_config SET locked_until = 99999999999").run();
    expect((await runTick(env, USER, utc(FIRST, "15:00"))).note).toBe("previous tick still running");
    await env.DB.prepare("UPDATE trade_bot_config SET locked_until = 0, run_broker = 'alpaca'").run();
    expect((await runTick(env, USER, utc(FIRST, "15:00"))).error).toMatch(/started on "alpaca"/);
  });
});
