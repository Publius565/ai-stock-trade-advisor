import { createApp } from "./app";
import { accessProblem } from "./lib/access";
import { runAllBots } from "./lib/bot";
import { assertPaperOnly } from "./lib/broker";
import { runWatch, WATCH_CRON } from "./lib/watch";
import type { Env } from "./types";

const app = createApp();

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);
    // Never take a password or session cookie over plain HTTP. Local runs have no HTTPS.
    if (url.protocol === "http:" && !["localhost", "127.0.0.1"].includes(url.hostname)) {
      url.protocol = "https:";
      return Response.redirect(url.toString(), 308);
    }
    const refused = await accessProblem(request, env);
    if (refused) return refused;
    if (url.pathname.startsWith("/api/")) {
      return app.fetch(request, env, ctx);
    }
    // SPA assets — fall through to Pages/assets binding
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response("UI not built. Run: npm run build:web", { status: 503 });
  },

  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    assertPaperOnly(env);
    const at = new Date(controller.scheduledTime);
    // Anything but the watch schedule is a bot check, so a mix-up never stops trading.
    if (controller.cron === WATCH_CRON) await runWatch(env, at);
    else await runAllBots(env, at);
  },
};
