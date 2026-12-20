import { newId } from "./crypto";

/** Blake's limit for this app, across everything that calls Claude. */
export const MONTHLY_CAP_USD = 10;
export const MODEL = "claude-opus-5-5";
/** Dollars per token for MODEL, checked 2026-12-20. Change both together. */
export const PRICE = { input: 4 / 1e6, output: 20 / 1e6 };
export const CAP_REACHED = `The $${MONTHLY_CAP_USD} monthly limit is reached. Claude starts again next month`;

/** Spent since a moment, given twice. Every check of the limit uses this. */
export const SPENT_SQL = `((SELECT COALESCE(SUM(cost_usd), 0) FROM trade_reviews WHERE created_at >= ?)
  + (SELECT COALESCE(SUM(cost_usd), 0) FROM claude_calls WHERE created_at >= ?))`;

/** Calendar month in UTC, which is how the Claude Console counts it. */
export function monthStart(unix: number): number {
  const d = new Date(unix * 1000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000;
}

export async function spentThisMonth(db: D1Database): Promise<number> {
  const since = monthStart(Math.floor(Date.now() / 1000));
  const row = await db.prepare(`SELECT ${SPENT_SQL} AS spent`).bind(since, since).first<{ spent: number }>();
  return row?.spent ?? 0;
}

export type Question = {
  system: string;
  prompt: string;
  schema: Record<string, unknown>;
  maxTokens: number;
  timeoutMs: number;
};

/** More than the call can cost: a token is never shorter than one byte. */
export function mostItCanCost(q: Question): number {
  const bytes = new TextEncoder().encode(q.system + q.prompt + JSON.stringify(q.schema)).length;
  return (bytes + 2000) * PRICE.input + q.maxTokens * PRICE.output;
}

/** One call, no tools. The answer is text in the form of the schema, still to be checked. */
export async function askClaude(
  apiKey: string,
  q: Question,
): Promise<{ cost: number; text?: string; error?: string }> {
  // Loaded here so the bot's own checks never spend time on it.
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  // No automatic retries: each could be billed, and only one call was set aside for.
  const client = new Anthropic({ apiKey, maxRetries: 0, timeout: q.timeoutMs, fetchOptions: { redirect: "manual" } });
  let message;
  try {
    message = await client.messages.create({
      model: MODEL,
      max_tokens: q.maxTokens,
      system: q.system,
      messages: [{ role: "user", content: q.prompt }],
      output_config: { effort: "medium", format: { type: "json_schema", schema: q.schema } },
    });
  } catch (e) {
    if (e instanceof Anthropic.APIError && typeof e.status === "number") {
      // Claude answered with an error, so nothing was charged.
      const hint =
        e instanceof Anthropic.AuthenticationError
          ? "the API key was not accepted"
          : e instanceof Anthropic.RateLimitError
            ? "too many requests, or the account's own limit is reached"
            : e.message.slice(0, 200);
      return { cost: 0, error: `Claude returned error ${e.status}: ${hint}` };
    }
    // No answer. It may still have been charged, so keep the full amount counted.
    return { cost: mostItCanCost(q), error: "No answer from Claude" };
  }
  const { usage } = message;
  const input =
    usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
  const cost = input * PRICE.input + usage.output_tokens * PRICE.output;
  if (message.stop_reason !== "end_turn") return { cost, error: `Claude stopped early (${message.stop_reason})` };
  return { cost, text: message.content.map((b) => (b.type === "text" ? b.text : "")).join("") };
}

const PENDING_SECONDS = 15 * 60;
const MAX_TRIES = 4;

/**
 * Sets aside the most a call can cost, makes it, and records what it did cost. Checking the
 * limit and reserving is one statement, so two at once cannot both slip under it. Each
 * subject is answered once, and tried at most four times.
 */
export async function askOnce<T>(
  db: D1Database,
  apiKey: string,
  call: { purpose: string; subject: string; question: Question; read: (text: string) => T | null },
): Promise<{ answer: T } | { note: string }> {
  const wall = Math.floor(Date.now() / 1000);
  const most = mostItCanCost(call.question);
  const since = monthStart(wall);
  const id = newId("call");
  const claimed = await db
    .prepare(
      `INSERT INTO claude_calls (id, purpose, subject, created_at, status, cost_usd)
       SELECT ?, ?, ?, ?, 'pending', ?
       WHERE NOT EXISTS (SELECT 1 FROM claude_calls WHERE purpose = ? AND subject = ? AND status = 'done')
         AND NOT EXISTS (SELECT 1 FROM claude_calls WHERE purpose = ? AND status = 'pending' AND created_at > ?)
         AND (SELECT COUNT(*) FROM claude_calls WHERE purpose = ? AND subject = ?) < ${MAX_TRIES}
         AND ${SPENT_SQL} + ? <= ?`,
    )
    .bind(
      id, call.purpose, call.subject, wall, most,
      call.purpose, call.subject,
      call.purpose, wall - PENDING_SECONDS,
      call.purpose, call.subject,
      since, since, most, MONTHLY_CAP_USD,
    )
    .run();
  if (!claimed.meta.changes) {
    return { note: (await spentThisMonth(db)) + most > MONTHLY_CAP_USD ? CAP_REACHED : "done, running or given up on" };
  }
  const reply = await askClaude(apiKey, call.question);
  const answer = reply.text == null ? null : call.read(reply.text);
  const error = reply.error ?? (answer == null ? "Claude's answer was not in the expected form" : null);
  await db
    .prepare(`UPDATE claude_calls SET status = ?, cost_usd = ?, error = ? WHERE id = ?`)
    .bind(error ? "failed" : "done", reply.cost, error, id)
    .run();
  return answer == null ? { note: `failed: ${error}` } : { answer };
}
