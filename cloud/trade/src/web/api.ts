import type { Names } from "../shared/stocks";

export type AuthUser = {
  id: string;
  email: string;
  name: string | null;
  role: string;
  permissions: Record<string, boolean | undefined>;
};

export type Risk = "conservative" | "moderate" | "aggressive";

export type BotStatus = {
  /** Null when the app has no usable keys; setup_problem says why. */
  broker: string | null;
  setup_problem?: string;
  profile: { risk_tolerance: Risk; max_position_pct: number; portfolio_value: number };
  config: {
    enabled: number;
    selling_out: number;
    last_tick_at: number | null;
    last_session: string | null;
    last_error: string | null;
  };
  scorecard: {
    started_at: number;
    risk: Risk;
    capital: number;
    value: number;
    /** The comparison below is as of this close. */
    last_day: string | null;
    close_pct: number | null;
    spy_pct: number | null;
    list_pct: number | null;
    ahead_of_spy: boolean | null;
    max_drawdown_pct: number;
    trading_days: number;
    normal: { low_pct: number; high_pct: number } | null;
    past_test: { per_year_pct: number; worst_drop_pct: number };
    change: { as_of: string; trade_day: string; status: "selling" | "buying" | "done"; note: string | null } | null;
  } | null;
  /** In dollars, for the current run. Null where a price or a cost is not known. */
  gains: { unrealized: number | null; unrealized_pct: number | null; realized: number | null } | null;
  decisions: Array<{ id: number; decided_at: number; symbol: string; action: string; reason: string }>;
};

export type Research = {
  claude: ClaudeTrial;
  simulated: boolean;
  newest: { as_of: string; status: "building" | "ready" | "failed"; error: string | null } | null;
  list: {
    as_of: string;
    last_day: string;
    items: Array<{
      rank: number;
      symbol: string;
      name: string;
      dollars_traded: number;
      close: number;
      average_200: number;
      momentum: number;
      momentum_rank: number;
    }>;
  } | null;
};

export type ClaudeTrial = {
  enabled: boolean;
  problem: string | null;
  record: {
    weeks: number;
    scored: number;
    right_pct: number | null;
    claimed_pct: number | null;
    picks_pct: number | null;
    list_pct: number | null;
  };
  made_day: string | null;
  forecasts: Array<{ symbol: string; beat_pct: number; reason: string }>;
  news: { stored: number; labelled: number };
};

/** Results of the current run. Percentages count from the start of the run. */
export type Results = {
  run: { started_day: string; capital: number; simulated: boolean };
  days: Array<{ day: string; value: number; spy_pct: number | null; list_pct: number | null }>;
  trades: Array<{ day: string; symbol: string; quantity: number; paid: number; sold: number; profit: number }>;
  /** Sales in the run that are not in trades, because what was paid is not known. */
  sales_left_out: number;
  /** Null when the broker cannot be reached. */
  holdings: Array<{ symbol: string; quantity: number; paid: number; price: number | null }> | null;
  forecasts: Array<{ day: string; right: number; wrong: number }>;
};

export type BotReviews = {
  enabled: boolean;
  email_enabled: boolean;
  spent_usd: number;
  cap_usd: number;
  problem: string | null;
  reviews: Array<{
    id: string;
    trade_date: string;
    simulated: boolean;
    emailed: boolean;
    figures: { holdings: number; buys: number; sells: number; net_change: number; run_net: number; run_pct: number; spy_pct: number | null };
    review: { headline: string; what_moved_it: string[]; what_it_did: string[]; anything_odd: string[] };
  }>;
};

/** Sent when the server no longer accepts the session, so the app can ask for a sign-in. */
export const SIGNED_OUT = "agent-green:signed-out";

/** An action that Cloudflare Access turned away. While set, nothing reloads the page, so the message stays. */
let notDone: string | null = null;

/**
 * Every request to the app. With X-Requested-With, Cloudflare Access answers 401 when its own
 * sign-in has run out, instead of redirecting. The app marks its own answers with X-Agent-Green.
 */
async function send(path: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(path, { ...init, headers: { ...init.headers, "X-Requested-With": "XMLHttpRequest" } });
  if (res.status !== 401 || res.headers.has("X-Agent-Green")) return res;
  // A press of Stop must never vanish in a reload: say that it did not happen.
  if (init.method && init.method !== "GET") {
    notDone = "Not done: your Cloudflare sign-in has ended. Reload the page, then try again.";
  }
  if (notDone) throw new Error(notDone);
  reloadForAccess();
  throw new Error("Your Cloudflare sign-in has ended. Reload the page.");
}

/** Only a full page load can show the Access sign-in. Once a minute at most, so it can never loop. */
function reloadForAccess() {
  const last = Number(sessionStorage.getItem("access-reload") ?? 0);
  if (Date.now() - last < 60_000) return;
  sessionStorage.setItem("access-reload", String(Date.now()));
  window.location.reload();
}

async function parseJson<T>(res: Response): Promise<T> {
  if (res.status === 401) window.dispatchEvent(new Event(SIGNED_OUT));
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    throw new Error((data as { error?: string }).error || res.statusText);
  }
  return data;
}

export const api = {
  async login(email: string, password: string) {
    const res = await send("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ email, password }),
    });
    return parseJson<{ user: AuthUser }>(res);
  },
  async logout() {
    const res = await send("/api/auth/logout", {
      method: "POST",
      credentials: "include",
    });
    return parseJson<{ ok: boolean }>(res);
  },
  async logoutEverywhere() {
    const res = await send("/api/sessions", { method: "DELETE", credentials: "include" });
    return parseJson<{ ok: boolean }>(res);
  },
  async me() {
    const res = await send("/api/auth/me", { credentials: "include" });
    return parseJson<{ user: AuthUser }>(res);
  },
  async getProfile() {
    const res = await send("/api/profile", { credentials: "include" });
    return parseJson<{ profile: Record<string, unknown> }>(res);
  },
  async putProfile(profile: Record<string, unknown>) {
    const res = await send("/api/profile", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify(profile),
    });
    return parseJson<{ ok: boolean }>(res);
  },
  async getWatchlists() {
    const res = await send("/api/watchlists", { credentials: "include" });
    return parseJson<{ watchlists: Array<Record<string, unknown>> }>(res);
  },
  async addSymbol(watchlistId: string, symbol: string) {
    const res = await send(`/api/watchlists/${watchlistId}/symbols`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ symbol }),
    });
    return parseJson<{ id: string }>(res);
  },
  async removeSymbol(watchlistId: string, symbol: string) {
    const res = await send(
      `/api/watchlists/${watchlistId}/symbols/${encodeURIComponent(symbol)}`,
      { method: "DELETE", credentials: "include" },
    );
    return parseJson<{ ok: boolean }>(res);
  },
  async scanMovers() {
    const res = await send("/api/scanner/movers", {
      method: "POST",
      credentials: "include",
    });
    return parseJson<{
      source: string;
      movers: Array<{
        symbol: string;
        change_pct: number;
        price: number;
        volume: number;
        overnight_tradable: boolean | null;
      }>;
    }>(res);
  },
  async connectBroker() {
    const res = await send("/api/broker/connect", {
      method: "POST",
      credentials: "include",
    });
    return parseJson<{ account: Record<string, unknown> }>(res);
  },
  async getAccount() {
    const res = await send("/api/broker/account", { credentials: "include" });
    return parseJson<{ account: Record<string, unknown> }>(res);
  },
  async getOrders() {
    const res = await send("/api/orders", { credentials: "include" });
    return parseJson<{ orders: Array<Record<string, unknown>> }>(res);
  },
  async placeOrder(body: {
    symbol: string;
    side: "buy" | "sell";
    quantity: number;
    order_type?: "market" | "limit";
    limit_price?: number;
  }) {
    const res = await send("/api/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify(body),
    });
    return parseJson<{ order: Record<string, unknown> }>(res);
  },
  async getPositions() {
    const res = await send("/api/positions", { credentials: "include" });
    return parseJson<{
      positions: Array<Record<string, unknown>>;
      source: string;
    }>(res);
  },
  async getQuote(symbol: string) {
    const res = await send(`/api/quote/${encodeURIComponent(symbol)}`, {
      credentials: "include",
    });
    return parseJson<{
      session: string;
      quote: { bid: number; ask: number; at: number } | null;
    }>(res);
  },
  async getBot(tradesOnly: boolean) {
    const res = await send(`/api/bot/status${tradesOnly ? "?trades=1" : ""}`, {
      credentials: "include",
    });
    return parseJson<BotStatus>(res);
  },
  async getResearch() {
    const res = await send("/api/research", { credentials: "include" });
    return parseJson<Research>(res);
  },
  async getNames() {
    const res = await send("/api/names", { credentials: "include" });
    return parseJson<{ names: Names }>(res);
  },
  async getResults() {
    const res = await send("/api/bot/results", { credentials: "include" });
    return parseJson<Results | { run: null }>(res);
  },
  async getReviews() {
    const res = await send("/api/bot/reviews", { credentials: "include" });
    return parseJson<BotReviews>(res);
  },
  async sellOut() {
    const res = await send("/api/bot/sell-out", { method: "POST", credentials: "include" });
    return parseJson<{ ok: boolean }>(res);
  },
  async keepStocks() {
    const res = await send("/api/bot/keep-stocks", { method: "POST", credentials: "include" });
    return parseJson<{ ok: boolean }>(res);
  },
  async startBot(newRun: boolean) {
    const res = await send("/api/bot/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ new_run: newRun }),
    });
    return parseJson<{ ok: boolean }>(res);
  },
  async stopBot() {
    const res = await send("/api/bot/stop", {
      method: "POST",
      credentials: "include",
    });
    return parseJson<{ ok: boolean }>(res);
  },
};
