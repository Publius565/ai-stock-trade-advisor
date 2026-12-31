import type { Env } from "../types";
import { createBroker } from "./broker";
import { emailOn, emailProblem, sendEmail, usd, type Mail } from "./email";
import { easternTime } from "./session";

/** After this long an unsent email is old news. */
const RETRY_SECONDS = 24 * 3600;

type Finished = {
  id: string;
  user_id: string;
  email: string;
  broker: string;
  as_of: string;
  created_at: number;
  finished_at: number;
  note: string | null;
};

export type ChangeFigures = {
  bought: number;
  bought_usd: number;
  sold: number;
  sold_usd: number;
  holdings: number;
  cash: number | null;
};

/** Emails the owner once each time the portfolio has been changed, or everything was sold. */
export async function emailChanges(env: Env, now: Date): Promise<string> {
  if (!emailOn(env)) return "nothing to send";
  const db = env.DB;
  const nowSec = Math.floor(now.getTime() / 1000);
  const rows = await db
    .prepare(
      `SELECT s.id, s.user_id, u.email, s.broker, s.as_of, s.created_at, s.finished_at, s.note
       FROM strategy_changes s
       JOIN trade_bot_config c ON c.user_id = s.user_id AND c.run_broker = s.broker AND c.run_started_at = s.run_started_at
       JOIN users u ON u.id = s.user_id
       JOIN app_memberships m ON m.user_id = s.user_id AND m.app_id = ?
       WHERE m.status = 'active' AND s.status = 'done' AND s.emailed_at IS NULL AND s.finished_at > ?
       ORDER BY s.finished_at`,
    )
    .bind(env.APP_ID || "trade", nowSec - RETRY_SECONDS)
    .all<Finished>();
  let sent = 0;
  for (const change of rows.results) {
    const figures = await countTrades(env, change, now);
    // Marked first, so two runs at once cannot both send it.
    const marked = await db
      .prepare(`UPDATE strategy_changes SET emailed_at = ? WHERE id = ? AND emailed_at IS NULL`)
      .bind(nowSec, change.id)
      .run();
    if (!marked.meta.changes) continue;
    try {
      await sendEmail(env, change.email, changeMail(change, figures));
      sent += 1;
    } catch (e) {
      await db.prepare(`UPDATE strategy_changes SET emailed_at = NULL WHERE id = ?`).bind(change.id).run();
      console.error(JSON.stringify({ event: "change_email_not_sent", message: emailProblem(e) }));
    }
  }
  return sent ? `${sent} sent` : "nothing to send";
}

async function countTrades(env: Env, change: Finished, now: Date): Promise<ChangeFigures> {
  const broker = await createBroker(env, change.user_id, now);
  const [trades, account, positions] = await Promise.all([
    env.DB.prepare(
      `SELECT side, COUNT(DISTINCT symbol) AS stocks, SUM(filled_quantity * COALESCE(filled_price, 0)) AS dollars
       FROM trade_orders
       WHERE user_id = ? AND broker = ? AND source = 'bot' AND filled_quantity > 0 AND created_at >= ? AND created_at <= ?
       GROUP BY side`,
    )
      .bind(change.user_id, change.broker, change.created_at, change.finished_at)
      .all<{ side: "buy" | "sell"; stocks: number; dollars: number }>(),
    broker.getAccount(),
    broker.getPositions(),
  ]);
  const side = (s: "buy" | "sell") => trades.results.find((t) => t.side === s);
  return {
    bought: side("buy")?.stocks ?? 0,
    bought_usd: side("buy")?.dollars ?? 0,
    sold: side("sell")?.stocks ?? 0,
    sold_usd: side("sell")?.dollars ?? 0,
    holdings: positions.filter((p) => p.quantity > 0).length,
    cash: account.cash ?? null,
  };
}

export function changeMail(c: Pick<Finished, "broker" | "as_of" | "finished_at" | "note">, f: ChangeFigures): Mail {
  const exit = c.as_of === "exit";
  const simulated = c.broker === "mock";
  const stocks = (n: number) => `${n} stock${n === 1 ? "" : "s"}`;
  const day = new Date(`${easternTime(new Date(c.finished_at * 1000)).date}T12:00:00Z`).toLocaleDateString("en-US", {
    timeZone: "UTC", weekday: "short", month: "short", day: "numeric",
  });
  const dollars = (v: number) => usd(v).replace(/\.\d\d$/, "");
  const done = exit
    ? `The bot sold ${stocks(f.sold)} and has turned itself off.`
    : f.bought || f.sold
      ? "The bot has finished this month's change. It normally trades again on the first trading day of next month."
      : "Nothing needed changing this month. The bot normally trades again on the first trading day of next month.";
  return {
    subject: `${exit ? "Everything sold" : `Bought ${f.bought}, sold ${f.sold}`}${c.note ? ", with problems" : ""} · Agent Green${simulated ? " (simulated)" : ""}`,
    tone: c.note ? "bad" : "good",
    when: day,
    warning: simulated ? "Simulated: these prices are invented." : undefined,
    big: exit ? "Everything is sold" : `Now holding ${stocks(f.holdings)}`,
    stats: [
      ["Bought", f.bought ? `${f.bought} for ${dollars(f.bought_usd)}` : "None"],
      ["Sold", f.sold ? `${f.sold} for ${dollars(f.sold_usd)}` : "None"],
      ...(f.cash == null ? [] : [["Cash left", dollars(f.cash)] as [string, string]]),
    ],
    intro: c.note ? `${done}\n\nSomething did not go through.` : done,
    // The note is the bot's own summary, and can quote the broker. Shown as text only.
    sections: c.note ? [{ title: "What did not go through", points: [c.note], none: "" }] : [],
    footer: ["Paper trading only: no real money is involved."],
  };
}
