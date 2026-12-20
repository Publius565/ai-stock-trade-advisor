/** US equity sessions in Eastern Time, driven by the broker's trading calendar. */

export type Session =
  | "overnight"
  | "pre_market"
  | "regular"
  | "after_hours"
  | "closed";

/** One trading day, as returned by Alpaca GET /v2/calendar. */
export type CalendarDay = {
  date: string; // YYYY-MM-DD
  open: string; // HH:MM
  close: string; // HH:MM
  session_open: string; // HHMM
  session_close: string; // HHMM
};

export type SessionInfo = {
  session: Session;
  /** The trading day this moment belongs to; overnight belongs to the next morning. */
  tradeDate: string;
  /** Trading or usable quotes are about to stop, or already have: exit, do not enter. */
  closingSoon: boolean;
};

export const ALL_SESSIONS: Session[] = ["overnight", "pre_market", "regular", "after_hours"];

const OVERNIGHT_START = 20 * 60;
const OVERNIGHT_END = 4 * 60;
const FLATTEN_LEAD_MINUTES = 30;

const ET = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

export function easternTime(now: Date): { date: string; minutes: number } {
  const p = Object.fromEntries(
    ET.formatToParts(now).map((x) => [x.type, x.value]),
  );
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    minutes: Number(p.hour) * 60 + Number(p.minute),
  };
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** "0930" or "09:30" -> minutes after midnight. */
function toMinutes(clock: string): number {
  const digits = clock.replace(":", "");
  return Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4));
}

/** `traded` lists the sessions with usable quotes; the bot leaves before one without. */
export function classifySession(
  now: Date,
  calendar: CalendarDay[],
  traded: Session[] = ALL_SESSIONS,
): SessionInfo {
  const { date, minutes } = easternTime(now);
  const tomorrow = addDays(date, 1);
  const today = calendar.find((d) => d.date === date);
  const tomorrowTrades = calendar.some((d) => d.date === tomorrow);

  if (minutes >= OVERNIGHT_START) {
    return {
      session: tomorrowTrades ? "overnight" : "closed",
      tradeDate: tomorrow,
      closingSoon: false,
    };
  }
  if (!today) return { session: "closed", tradeDate: date, closingSoon: false };

  const open = toMinutes(today.open);
  const close = toMinutes(today.close);
  let session: Session;
  if (minutes < OVERNIGHT_END) session = "overnight";
  else if (minutes < open) session = "pre_market";
  else if (minutes < close) session = "regular";
  else if (minutes < toMinutes(today.session_close)) session = "after_hours";
  else session = "closed";

  const beforeBreak = !tomorrowTrades && minutes >= close - FLATTEN_LEAD_MINUTES;
  const beforeQuoteGap =
    !traded.includes(session) ||
    (session === "overnight" &&
      !traded.includes("pre_market") &&
      minutes >= OVERNIGHT_END - FLATTEN_LEAD_MINUTES) ||
    (session === "regular" &&
      !traded.includes("after_hours") &&
      minutes >= close - FLATTEN_LEAD_MINUTES);
  return { session, tradeDate: date, closingSoon: beforeBreak || beforeQuoteGap };
}
