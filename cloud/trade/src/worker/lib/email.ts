import type { Env } from "../types";

export const emailOn = (env: Env) => Boolean(env.REVIEW_EMAIL && env.REVIEW_EMAIL_FROM);

/** Plain text only, so nothing from a log or from Claude can become markup. */
export async function sendEmail(env: Env, to: string, mail: { subject: string; text: string }): Promise<void> {
  await env.REVIEW_EMAIL!.send({
    from: { email: env.REVIEW_EMAIL_FROM!, name: "Agent Green" },
    to,
    subject: mail.subject,
    text: mail.text,
  });
}

export function emailProblem(e: unknown): string {
  const code = (e as { code?: string }).code;
  return `${code ? `${code}: ` : ""}${e instanceof Error ? e.message : String(e)}`.slice(0, 200);
}
