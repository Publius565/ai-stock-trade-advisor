import { createApp } from "./app";
import { runAllBots } from "./lib/bot";
import { assertPaperOnly } from "./lib/broker";
import type { Env } from "./types";

const app = createApp();

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);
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
    await runAllBots(env, new Date(controller.scheduledTime));
  },
};
