import type { Env } from "../types";
import { emailOn, emailProblem, sendEmail, type Mail } from "./email";
import { deleteOldSessions } from "./auth";
import { emailChanges } from "./changes";
import { isForecastTime, runForecasts } from "./forecast";
import { collectNews } from "./news";
import { runReviews } from "./review";
import { recordDay } from "./scorecard";
import { ensureStockList } from "./stocklist";

/**
 * Runs apart from the bot's 5-minute checks, so it still works when those fail, are cut
 * off part-way, or never start. Must match wrangler.jsonc.
 */
export const WATCH_CRON = "7,22,37,52 * * * *";

/** Three failed checks in a row: the first one, then 10 minutes later the third. */
const FAILING_SECONDS = 10 * 60;
/** Checks run every 5 minutes, market open or not, so this means several were missed. */
const SILENT_SECONDS = 20 * 60;

export async function runWatch(env: Env, scheduledAt: Date): Promise<void> {
  const now = env.ALPACA_API_KEY ? new Date() : scheduledAt;
  // Each on its own, so one that fails never holds up the next.
  const step = async (event: string, quiet: RegExp, run: () => Promise<string | void>) => {
    try {
      const note = await run();
      if (note && !quiet.test(note)) console.log(JSON.stringify({ event, note }));
    } catch (e) {
      console.error(JSON.stringify({ event: `${event}_failed`, message: e instanceof Error ? e.message : String(e) }));
    }
  };
  await step("watch", /^$/, () => watchBots(env, scheduledAt));
  await step("session_cleanup", /^$/, () => deleteOldSessions(env.DB, Math.floor(Date.now() / 1000)));
  await step("scorecard", /^(not|nothing)/, () => recordDay(env, scheduledAt));
  await step("change_email", /^nothing/, () => emailChanges(env, now));
  if (isReviewTime(scheduledAt)) await step("reviews", /^$/, () => runReviews(env, scheduledAt));
  await step("stock_list", /^nothing/, () => ensureStockList(env, now));
  // Every evening, weekends included. News already stored is not fetched again.
  if (scheduledAt.getUTCHours() === 22) await step("news", /^(not|0 stored, 0)/, () => collectNews(env, now));
  if (isForecastTime(scheduledAt)) await step("forecasts", /^$/, () => runForecasts(env, now));
}

/**
 * After the 4 PM ET close and the day's scorecard entry, in both winter and summer time,
 * and before 8 PM. The first slot normally does it; the rest are second chances.
 */
export function isReviewTime(at: Date): boolean {
  const weekday = at.getUTCDay() >= 1 && at.getUTCDay() <= 5;
  return weekday && ((at.getUTCHours() === 21 && at.getUTCMinutes() === 52) || at.getUTCHours() === 22);
}

type Watched = {
  user_id: string;
  email: string;
  enabled: number;
  last_tick_at: number | null;
  updated_at: number;
  last_error: string | null;
  failing_since: number | null;
  alerted_at: number | null;
};

/** One email when the running bot is in trouble, and one when it has recovered. */
export async function watchBots(env: Env, scheduledAt: Date): Promise<void> {
  if (!emailOn(env)) return;
  // Same as the bot: a chosen time is only for simulation.
  const now = Math.floor((env.ALPACA_API_KEY ? Date.now() : scheduledAt.getTime()) / 1000);
  const rows = await env.DB.prepare(
    `SELECT c.user_id, u.email, c.enabled, c.last_tick_at, c.updated_at, c.last_error, c.failing_since, c.alerted_at
     FROM trade_bot_config c
     JOIN users u ON u.id = c.user_id
     JOIN app_memberships m ON m.user_id = c.user_id AND m.app_id = ?
     WHERE m.status = 'active' AND (c.enabled = 1 OR c.alerted_at IS NOT NULL)`,
  )
    .bind(env.APP_ID || "trade")
    .all<Watched>();

  for (const bot of rows.results) {
    const problem = bot.enabled ? findProblem(bot, now) : null;
    if (Boolean(problem) === (bot.alerted_at != null)) continue;
    const next = problem ? now : null;
    // Marked first, so two runs at once cannot both send it.
    const marked = await env.DB.prepare(
      `UPDATE trade_bot_config SET alerted_at = ? WHERE user_id = ? AND alerted_at IS ?`,
    )
      .bind(next, bot.user_id, bot.alerted_at)
      .run();
    // Stopped by hand while in trouble: the owner already knows.
    if (!marked.meta.changes || !bot.enabled) continue;
    try {
      await sendEmail(env, bot.email, problem ? problemMail(problem) : recoveredMail(bot));
      console.log(JSON.stringify({ event: "alert_sent", kind: problem ? "problem" : "recovered" }));
    } catch (e) {
      await env.DB.prepare(`UPDATE trade_bot_config SET alerted_at = ? WHERE user_id = ?`)
        .bind(bot.alerted_at, bot.user_id)
        .run();
      console.error(JSON.stringify({ event: "alert_not_sent", message: emailProblem(e) }));
    }
  }
}

export function readable(unix: number): string {
  const text = new Date(unix * 1000).toLocaleString("en-US", {
    timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
  return `${text.replace(/\s/g, " ")} ET`;
}

type Problem = { title: string; detail: string };

export function findProblem(
  bot: Pick<Watched, "last_tick_at" | "updated_at" | "last_error" | "failing_since">,
  now: number,
): Problem | null {
  // Pressing Start counts, so an old run's last check is not taken for a missed one.
  const lastSign = Math.max(bot.last_tick_at ?? 0, bot.updated_at);
  if (now - lastSign >= SILENT_SECONDS) {
    return {
      title: "checks have stopped",
      detail: `No check has finished since ${readable(lastSign)}. They should run every 5 minutes.`,
    };
  }
  if (bot.failing_since != null && now - bot.failing_since >= FAILING_SECONDS) {
    return {
      title: "checks are failing",
      detail: `Checks have been failing since ${readable(bot.failing_since)}. The last error was:\n${bot.last_error ?? "unknown"}`,
    };
  }
  return null;
}

export const problemMail = ({ title, detail }: Problem): Mail => ({
  subject: `Problem: ${title} · Agent Green`,
  tone: "bad",
  when: "Needs a look",
  big: `The bot's ${title}`,
  intro: detail,
  sections: [
    {
      title: "What to do",
      points: [
        "Open the Bot page to see its state, or Alpaca's paper dashboard to see its positions.",
        "While this lasts, the bot may not be able to sell what it holds.",
      ],
      none: "",
    },
  ],
  footer: ["You will get one more email when it recovers.", "Paper trading only: no real money is involved."],
});

export const recoveredMail = (bot: Pick<Watched, "last_tick_at" | "updated_at">): Mail => ({
  subject: "Recovered: checks are working again · Agent Green",
  tone: "good",
  when: "Recovered",
  big: "The bot is working again",
  intro: `Its last check ran at ${readable(bot.last_tick_at ?? bot.updated_at)}.`,
  footer: ["Paper trading only: no real money is involved."],
});
