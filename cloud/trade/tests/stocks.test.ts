import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { findStocks, shortName, stockPage, type Names } from "../src/shared/stocks";
import type { BotStatus } from "../src/web/api";
import { Scorecard } from "../src/web/pages/BotPage";
import { Trial } from "../src/web/pages/ResearchPage";
import { NamesContext, Stock, StockText } from "../src/web/stocks";
import { mailHtml, mailText, sendEmail } from "../src/worker/lib/email";
import { getNames } from "../src/worker/lib/names";
import { reviewMail } from "../src/worker/lib/review";
import { signInMail } from "../src/worker/lib/security";
import { ensureStockList } from "../src/worker/lib/stocklist";
import { problemMail } from "../src/worker/lib/watch";
import type { Env } from "../src/worker/types";
import { testDb } from "./d1";

const NAMES: Names = { MRNA: "Moderna", CRWD: "CrowdStrike Holdings", "BRK.B": "Berkshire Hathaway", SPY: "S&P 500 index fund", V: "Visa", ET: "Energy Transfer", US: "Made Up" };
const page = (symbol: string) => `https://stockanalysis.com/stocks/${symbol}/`;
/** What a reader sees: the names in the text, and [linked symbols]. */
const show = (text: string, names = NAMES) =>
  findStocks(text, names).map((p) => (typeof p === "string" ? p : `[${p.symbol}]${p.name ? ` ${p.name}` : ""}`)).join("");

describe("a stock's page", () => {
  it("is made from the symbol, dots included", () => {
    expect(stockPage("MRNA", "Moderna")).toBe(page("mrna"));
    expect(stockPage("BRK.B")).toBe(page("brk.b"));
  });

  it("is never made from anything but a symbol", () => {
    for (const s of ["", "mrna", "../login", "A/B", "A?x=1", "TOOLONG", "A.BC", "MRNA\n", "javascript:alert(1)", "//evil.example"]) expect(stockPage(s), s).toBeNull();
  });

  it("is not given for an invented company", () => {
    expect(stockPage("ZAA", "Invented Company ZAA")).toBeNull();
  });
});

describe("company names", () => {
  it.each([
    ["NVIDIA Corporation Common Stock", "NVIDIA"],
    ["Palo Alto Networks, Inc. Common Stock", "Palo Alto Networks"],
    ["Alphabet Inc. Class C Capital Stock", "Alphabet"],
    ["Berkshire Hathaway Inc. Class B", "Berkshire Hathaway"],
    ["Meta Platforms, Inc. - Class A Common Stock", "Meta Platforms"],
    ["Arm Holdings plc American Depositary Shares", "Arm Holdings"],
    ["Nebius Group N.V. Class A Ordinary Shares", "Nebius Group"],
    ["ASML Holding N.V. New York Registry Shares", "ASML Holding"],
    ["Taiwan Semiconductor Manufacturing Company Ltd.", "Taiwan Semiconductor Manufacturing Company"],
    ["Eli Lilly and Company", "Eli Lilly and Company"],
    ["The Walt Disney Company", "The Walt Disney Company"],
    ["JPMorgan Chase & Co. Common Stock", "JPMorgan Chase & Co."],
    ["Goldman Sachs Group, Inc. (The) Common Stock", "Goldman Sachs Group"],
    ["Warner Bros. Discovery, Inc. Series A Common Stock", "Warner Bros. Discovery"],
    ["BP p.l.c.", "BP"],
    ["Visa Inc.", "Visa"],
    ["Common Stock", "Common Stock"],
  ])("shortens %s", (full, short) => expect(shortName(full)).toBe(short));

  it("come from the newest list a stock was on, for this broker only", async () => {
    const env = { DB: testDb(), ALLOW_SIMULATED: "true" } as Env;
    const add = (broker: string, as_of: string, symbol: string, name: string) =>
      env.DB.prepare(`INSERT INTO stock_list_items VALUES (?, ?, 1, ?, ?, 1, 1, 1, 1, 1, 1)`).bind(broker, as_of, symbol, name).run();
    await add("mock", "2026-11", "FB", "Meta Platforms, Inc.");
    await add("mock", "2026-10", "FB", "Facebook, Inc.");
    await add("mock", "2026-09", "OLD", "Gone Corp");
    await add("alpaca", "2026-11", "XYZ", "Block, Inc.");
    expect(await getNames(env)).toEqual({ FB: "Meta Platforms", OLD: "Gone", SPY: "S&P 500 index fund" });
  });

  it("never link the simulated broker's companies to a real one", async () => {
    const env = { DB: testDb(), ALLOW_SIMULATED: "true" } as Env;
    await ensureStockList(env, new Date("2026-12-21T15:00:00Z"));
    const names = await getNames(env);
    expect(Object.keys(names)).toHaveLength(101);
    expect(Object.keys(names).filter((s) => stockPage(s, names[s]))).toEqual(["SPY"]);
  });
});

describe("symbols in text", () => {
  it("get a name once, and a link every time", () => {
    expect(show("Biggest help: MRNA (+$112.94), CRWD (+$104.30).")).toBe("Biggest help: [MRNA] Moderna (+$112.94), [CRWD] CrowdStrike Holdings (+$104.30).");
    expect(show("MRNA rose, then MRNA fell.")).toBe("[MRNA] (Moderna) rose, then [MRNA] fell.");
    expect(show("Sold BRK.B. Kept V.")).toBe("Sold [BRK.B] (Berkshire Hathaway). Kept [V] (Visa).");
  });

  it("keep the sentence readable", () => {
    expect(show("Better than SPY's -0.9%, or SPY’s; SPY fell.")).toBe("Better than [SPY]'s -0.9%, or [SPY]’s; [SPY] (S&P 500 index fund) fell.");
    expect(show("Moderna (MRNA) rose.")).toBe("Moderna ([MRNA]) rose.");
    expect(show("CrowdStrike (CRWD) rose, and moderna (MRNA).")).toBe("CrowdStrike ([CRWD]) rose, and moderna ([MRNA]).");
    expect(show("Vaccines (MRNA, V) and CRWD's fall.")).toBe("Vaccines ([MRNA] Moderna, [V] Visa) and [CRWD] (CrowdStrike Holdings)'s fall.");
  });

  it("are found in a word like PM only next to an amount or a percentage", () => {
    const names = { ...NAMES, PM: "Philip Morris International" };
    expect(show("Cost most: PM (-$42.10), ET (\u2212$9.00).", names)).toBe("Cost most: [PM] Philip Morris International (-$42.10), [ET] Energy Transfer (\u2212$9.00).");
    expect(show("PM (+3.1%), ET +$42, PM -0.5%", names)).toBe("[PM] Philip Morris International (+3.1%), [ET] (Energy Transfer) +$42, [PM] -0.5%");
    for (const text of ["At 4 PM (ET).", "4 PM ($3 fee)", "4 PM, +$5", "4 PM (+$5)", "4 PM +2%"]) expect(show(text, names), text).toBe(text);
  });

  it("are not a moving average or a class of shares", () => {
    const names = { MA: "Mastercard", C: "Citigroup", GOOG: "Alphabet", NVDA: "NVIDIA" };
    for (const text of ["Above its 200-day MA.", "200 day MA", "Below its MA today."]) expect(show(text, names), text).toBe(text);
    expect(show("Google Class C (GOOG) rose, C fell.", names)).toBe("Google Class C ([GOOG] Alphabet) rose, [C] (Citigroup) fell.");
    expect(show("MA (+$3.00), after a 5-day NVDA rally.", names)).toBe("[MA] Mastercard (+$3.00), after a 5-day [NVDA] (NVIDIA) rally.");
  });

  it("are found in the bot's own note, also when they are words", () => {
    const names = { PM: "Philip Morris International", ON: "ON Semiconductor" };
    expect(show("2 not finished. PM: did not fill; ON: no price", names)).toBe("2 not finished. [PM] (Philip Morris International): did not fill; [ON] (ON Semiconductor): no price");
    expect(show("Checked at 4 PM: nothing", names)).toBe("Checked at 4 PM: nothing");
  });

  it("are found on both sides of a slash, but not in an address", () => {
    const names = { GOOG: "Alphabet", GOOGL: "Alphabet" };
    expect(show("GOOG/GOOGL rose", names)).toBe("[GOOG] (Alphabet)/[GOOGL] (Alphabet) rose");
    for (const text of ["/GOOG", "/v2/orders/GOOG", "GOOG/v2"]) expect(show(text, names), text).toBe(text);
  });

  it("keep their name when the text only has a word like it", () => {
    const names = { MSTR: "Strategy", XYZ: "Block" };
    expect(show("MSTR (-$90.10) hurt; the strategy did not trade.", names)).toBe("[MSTR] Strategy (-$90.10) hurt; the strategy did not trade.");
    expect(show("XYZ was blocked. Blocked!", names)).toBe("[XYZ] (Block) was blocked. Blocked!");
  });

  it("are not named again once the text has named them", () => {
    const seen = new Set<string>();
    findStocks("Moderna (MRNA) led.", NAMES, seen);
    expect(findStocks("MRNA rose.", NAMES, seen)).toEqual([{ symbol: "MRNA" }, " rose."]);
  });

  it("are not found in other words", () => {
    for (const text of ["At 4 PM ET in the US.", "mrna", "XMRNA MRNAX MRNA_1 MRNA2", "MRNA-led", "V+1", "/v2/MRNA", "x.MRNA", "$V", "constructor toString __proto__ UNKNOWN"]) expect(show(text), text).toBe(text);
  });

  it("leave the text itself unchanged", () => {
    const text = "SPY's day: MRNA (+$1), CRWD.\nET <b>V</b> & BRK.B";
    expect(findStocks(text, NAMES).map((p) => (typeof p === "string" ? p : p.symbol)).join("")).toBe(text);
    expect(findStocks("", NAMES)).toEqual([]);
  });
});

const mail = (review: object) =>
  reviewMail({
    trade_date: "2026-12-30", broker: "alpaca", period_start: Date.parse("2026-12-29T21:52:00Z") / 1000,
    figures_json: JSON.stringify({ holdings: 60, buys: 0, sells: 0, net_change: -206.49, run_net: -1047.88, run_pct: -1.05, spy_pct: -0.1, list_pct: 0 }),
    review_json: JSON.stringify({ headline: "A smaller drop than SPY's -0.9%.", what_moved_it: ["Help: MRNA (+$112.94) and BRK.B.", "MRNA again, and SPY."], what_it_did: [], anything_odd: [], ...review }),
  });
const links = (html: string) => [...html.matchAll(/<a href="([^"]*)"[^>]*>([^<]*)<\/a>/g)].map((m) => [m[2], m[1]]);

describe("emails", () => {
  it("link every symbol in the styled version", () => {
    const html = mailHtml(mail({}), null, NAMES);
    expect(links(html)).toEqual([["SPY", page("spy")], ["MRNA", page("mrna")], ["BRK.B", page("brk.b")], ["MRNA", page("mrna")], ["SPY", page("spy")]]);
    expect(html).toMatch(/MRNA<\/a> <span style="color:[^"]+">Moderna<\/span> \(\+\$112\.94\)/);
    expect(html.match(/Moderna/g)).toHaveLength(1);
    expect(html).toContain("(S&amp;P 500 index fund)");
  });

  it("name the stocks and list their pages in the plain version", () => {
    const text = mailText(mail({}), null, NAMES);
    expect(text).toContain("- Help: MRNA Moderna (+$112.94) and BRK.B (Berkshire Hathaway).\n- MRNA again, and SPY (S&P 500 index fund).");
    expect(text).toContain(`About these stocks\n- SPY, S&P 500 index fund: ${page("spy")}\n- MRNA, Moderna: ${page("mrna")}\n- BRK.B, Berkshire Hathaway: ${page("brk.b")}\n\n`);
    expect(mailText(mail({ headline: "Quiet.", what_moved_it: [] }), null, NAMES)).not.toContain("About these stocks");
  });

  it("let neither Claude's words nor a name add a link or markup", () => {
    const nasty = `MRNA <a href="https://evil.example">CRWD</a> [V](https://evil.example/V) javascript:MRNA`;
    const html = mailHtml(mail({ headline: nasty, what_moved_it: [nasty] }), null, { ...NAMES, MRNA: `<img src=x onerror="a()">` });
    expect(links(html).every(([, href]) => /^https:\/\/stockanalysis\.com\/stocks\/[a-z.]+\/$/.test(href!))).toBe(true);
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;a href=&quot;https://evil.example&quot;&gt;");
  });

  const send = async (m: Parameters<typeof sendEmail>[2], DB: unknown) => {
    let sent: any;
    const env = { DB, ALLOW_SIMULATED: "true", REVIEW_EMAIL: { send: async (x: any) => { sent = x; } }, REVIEW_EMAIL_FROM: "bot@example.com" } as unknown as Env;
    await sendEmail(env, "me@example.com", m);
    return sent as { text: string; html: string };
  };

  it("go out with the names in the database, and without them when it fails", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const DB = testDb();
    await DB.prepare(`INSERT INTO stock_list_items VALUES ('mock', '2026-11', 1, 'MRNA', 'Moderna, Inc.', 1, 1, 1, 1, 1, 1)`).run();
    const alert = problemMail({ title: "checks are failing", detail: "No price for MRNA" });
    expect((await send(alert, DB)).text).toContain("No price for MRNA (Moderna)");
    expect((await send(alert, { prepare: () => { throw new Error("down"); } })).text).toContain("No price for MRNA\n");
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
  });

  it("do not take the place of a sign-in for a stock", async () => {
    const DB = testDb();
    await DB.prepare(`INSERT INTO stock_list_items VALUES ('mock', '2026-11', 1, 'DE', 'Deere & Company', 1, 1, 1, 1, 1, 1)`).run();
    const request = Object.assign(new Request("https://app.example.com"), { cf: { city: "Berlin", country: "DE" } });
    const { text, html } = await send(signInMail("now", request), DB);
    expect(text).toContain("Berlin, DE.");
    expect(html).not.toContain("stockanalysis");
  });
});

describe("pages", () => {
  const render = (element: ReturnType<typeof createElement>) => renderToStaticMarkup(createElement(NamesContext, { value: NAMES }, element));

  it("show the name under a linked symbol, and open it in a new tab", () => {
    expect(render(createElement(Stock, { symbol: "MRNA" }))).toBe(
      `<a class="symbol" href="${page("mrna")}" target="_blank" rel="noopener noreferrer" title="Moderna, on Stock Analysis">MRNA</a><span class="company">Moderna</span>`,
    );
    expect(render(createElement(Stock, { symbol: "QQQ" }))).toBe(`<a class="symbol" href="${page("qqq")}" target="_blank" rel="noopener noreferrer">QQQ</a>`);
    expect(render(createElement(Stock, { symbol: "<b>" }))).toBe("&lt;b&gt;");
  });

  it("link symbols in Claude's words, and nothing else", () => {
    const html = render(createElement(StockText, { text: `MRNA (+$1) <a href="https://evil.example">x</a>` }));
    expect(html.match(/<a /g)).toHaveLength(1);
    expect(html).toContain(`</a><span class="muted"> Moderna</span> (+$1) &lt;a href`);
  });

  it("link the stocks in the reasons for a forecast", () => {
    const claude = { enabled: true, problem: null, record: { weeks: 0, scored: 0, right_pct: null, claimed_pct: null, picks_pct: null, list_pct: null }, made_day: "2026-12-25", forecasts: [{ symbol: "V", beat_pct: 52, reason: "New deal with MRNA." }], news: { stored: 0, labelled: 0 } };
    expect(render(createElement(Trial, { claude }))).toMatch(/New deal with <a [^>]+>MRNA<\/a><span class="muted"> \(Moderna\)<\/span>\./);
  });

  it("name SPY on the scorecard", () => {
    const card = { started_at: 0, risk: "moderate", capital: 1, value: 1, last_day: "2026-12-30", close_pct: 0, spy_pct: 0, list_pct: 0, ahead_of_spy: false, max_drawdown_pct: 0, trading_days: 7, normal: null, past_test: { per_year_pct: 1, worst_drop_pct: 1 }, change: null } as NonNullable<BotStatus["scorecard"]>;
    expect(render(createElement(Scorecard, { card, gains: null }))).toMatch(/Holding <a [^>]+>SPY<\/a><span class="muted"> \(S&amp;P 500 index fund\)<\/span> instead/);
  });
});
