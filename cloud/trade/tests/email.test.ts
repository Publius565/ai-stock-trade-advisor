import { describe, expect, it } from "vitest";
import { mailHtml, mailText, sendEmail, type Mail } from "../src/worker/lib/email";
import { reviewMail } from "../src/worker/lib/review";
import { problemMail, recoveredMail } from "../src/worker/lib/watch";
import type { Env } from "../src/worker/types";

const at = (iso: string) => Date.parse(iso) / 1000;
const row = (figures: object = {}, review: object = {}, extra: object = {}) => ({
  trade_date: "2026-12-21",
  broker: "alpaca",
  period_start: at("2026-12-21T01:00:00Z"),
  figures_json: JSON.stringify({ holdings: 61, buys: 1, sells: 2, net_change: 12.4, run_net: -1038.1, run_pct: -1.04, spy_pct: 0.4, list_pct: 0.2, ...figures }),
  review_json: JSON.stringify({ headline: "A quiet day.", what_it_did: ["Sold AAPL."], what_moved_it: [], anything_odd: [], ...review }),
  ...extra,
});

describe("review email", () => {
  it("leads with the result, in the subject and the body", () => {
    const m = reviewMail(row());
    expect(m.subject).toBe("+$12.40 today · Agent Green, Dec 21");
    expect(m).toMatchObject({ big: "+$12.40", bigTone: "good", when: "Mon, Dec 21", warning: undefined });
    expect(m.stats).toEqual([["This run", "-$1,038.10"], ["SPY, same time", "+0.40%"], ["Buys / sells", "1 / 2"]]);
  });

  it("colors losses red and leaves an unchanged day plain", () => {
    expect(reviewMail(row({ net_change: -3 }))).toMatchObject({ big: "-$3.00", bigTone: "bad", tone: "good" });
    const flat = reviewMail(row({ net_change: 0, spy_pct: null }));
    expect(flat.big).toBe("$0.00");
    expect(flat.bigTone).toBeUndefined();
    expect(flat.stats).toHaveLength(2);
    expect(reviewMail(row({ buys: 0, sells: 0 })).stats!.at(-1)).toEqual(["Stocks held", "61"]);
  });

  it("says \"today\" only when it covers one trading day", () => {
    const from = (iso: string) => reviewMail(row({}, {}, { period_start: at(iso) })).bigNote;
    expect(from("2026-12-18T21:22:00Z")).toBe("today"); // Friday to Monday
    expect(from("2026-12-17T21:22:00Z")).toBe("since Dec 17"); // Friday's review failed
  });

  it("counts the day a run starts on, when it starts before the close", () => {
    const span = (start: string, trade_date: string) => reviewMail(row({}, {}, { period_start: at(start), trade_date })).bigNote;
    // Started Monday at 10 AM ET, and Monday's review failed: Tuesday's covers both days.
    expect(span("2026-12-21T15:00:00Z", "2026-12-22")).toBe("since Dec 21, after costs");
    expect(span("2026-12-21T15:00:00Z", "2026-12-21")).toBe("today, after costs"); // Monday's own review
    expect(span("2026-12-21T20:59:00Z", "2026-12-22")).toBe("since Dec 21, after costs"); // a minute before the close
    expect(span("2026-12-21T21:00:00Z", "2026-12-22")).toBe("today, after costs"); // at the close
    expect(span("2026-12-22T01:00:00Z", "2026-12-22")).toBe("today, after costs"); // Monday 8 PM, already Tuesday's session
    expect(span("2026-12-19T15:00:00Z", "2026-12-21")).toBe("today, after costs"); // started on a Saturday
    expect(span("2026-07-06T19:59:00Z", "2026-07-07")).toBe("since Jul 6, after costs"); // summer time
    expect(span("2026-07-06T20:00:00Z", "2026-07-07")).toBe("today, after costs");
  });

  it("marks simulated results", () => {
    const m = reviewMail(row({}, {}, { broker: "mock" }));
    expect(m.subject).toContain("(simulated)");
    expect(mailText(m, null)).toMatch(/^SIMULATED/);
  });
});

describe("email versions", () => {
  const nasty = `<img src=x onerror="a()"> & '<a href="http://evil.example">click</a>'`;

  it("never turns text from Claude or a log into markup", () => {
    const mails: Mail[] = [
      reviewMail(row({}, { headline: nasty, what_it_did: [nasty], what_moved_it: [nasty], anything_odd: [nasty] })),
      problemMail({ title: "checks are failing", detail: `The last error was:\n${nasty}` }),
    ];
    for (const m of mails) {
      const html = mailHtml(m, null);
      expect(html).not.toContain("<img");
      expect(html).not.toContain("<a ");
      expect(html).toContain("&lt;img src=x onerror=&quot;a()&quot;&gt;");
    }
  });

  it("carries the same facts in both, and loads nothing from outside", () => {
    const m = reviewMail(row());
    const [text, html] = [mailText(m, "https://app.example.com/bot"), mailHtml(m, "https://app.example.com/bot")];
    for (const fact of ["+$12.40", "-$1,038.10", "+0.40%", "1 / 2", "A quiet day.", "Sold AAPL.", "Nothing unusual.", "Not investment advice."]) {
      expect(text, fact).toContain(fact);
      expect(html, fact).toContain(fact);
    }
    expect(html).not.toMatch(/<img|<script|<link|url\(|src=/);
    expect(html.match(/https?:\/\/[^"<]+/g)).toEqual(["https://app.example.com/bot"]);
  });

  it("uses red for a problem and green for a recovery", () => {
    expect(mailHtml(problemMail({ title: "checks have stopped", detail: "x" }), null)).toContain("background:#b3372b");
    const ok = mailHtml(recoveredMail({ last_tick_at: at("2026-12-22T15:00:00Z"), updated_at: 0 }), null);
    expect(ok).toContain("background:#1f7048");
    expect(ok).not.toContain("#b3372b");
    expect(ok).toContain("Tue, Dec 22, 10:00 AM ET");
  });

  it.each([
    ["https://app.example.com", "https://app.example.com/bot"],
    [undefined, null], ["", null], ["nonsense", null], ["http://app.example.com", null], ["javascript:alert(1)", null],
  ])("with the app address %s, links to %s", async (APP_URL, link) => {
    let sent: any;
    const env = { REVIEW_EMAIL: { send: async (m: any) => { sent = m; } }, REVIEW_EMAIL_FROM: "bot@example.com", APP_URL } as unknown as Env;
    await sendEmail(env, "me@example.com", reviewMail(row()));
    expect(sent.html.includes("Open the Bot page")).toBe(link != null);
    expect(sent.text.includes(`Open the Bot page: ${link}`)).toBe(link != null);
  });
});
