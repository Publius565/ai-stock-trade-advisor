import { FormEvent, useCallback, useEffect, useState } from "react";
import { api, type BotReviews, type BotStatus } from "../api";

// The bot only checks every 5 minutes, and each refresh reads the whole run's trades.
const REFRESH_MS = 120_000;

const SESSION_LABEL: Record<string, string> = {
  overnight: "Overnight",
  pre_market: "Pre-market",
  regular: "Regular",
  after_hours: "After-hours",
  closed: "Closed",
};

const usd = (v: number) =>
  `${v < 0 ? "−" : ""}$${Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pct = (v: number | null) => (v == null ? "—" : `${v < 0 ? "−" : ""}${Math.abs(v).toFixed(2)}%`);
const tone = (v: number | null) => (v == null || v === 0 ? undefined : v > 0 ? "gain" : "loss");
const verdict = (passing: boolean | null) => (passing == null ? "no result" : passing ? "Pass" : "Fail");
const when = (s: number | null) =>
  s == null
    ? "never"
    : new Date(s * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export function BotPage() {
  const [status, setStatus] = useState<BotStatus | null>(null);
  const [tradesOnly, setTradesOnly] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(
    () => api.getBot(tradesOnly).then(setStatus),
    [tradesOnly],
  );

  useEffect(() => {
    const load = () => void refresh().catch((e) => setError(e.message));
    load();
    // A tab left open in the background should not use up the daily database reads.
    const loadIfVisible = () => {
      if (!document.hidden) load();
    };
    const timer = setInterval(loadIfVisible, REFRESH_MS);
    document.addEventListener("visibilitychange", loadIfVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", loadIfVisible);
    };
  }, [refresh]);

  const act = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong");
    }
    await refresh().catch(() => undefined);
    setBusy(false);
  };

  if (!status) {
    if (!error) return <p className="muted">Loading…</p>;
    // Stopping must not depend on the rest of the page.
    return (
      <div className="panel">
        <p className="error" role="alert">{error}</p>
        <button type="button" className="danger" disabled={busy} onClick={() => void act(api.stopBot)}>
          Stop trading now
        </button>
      </div>
    );
  }
  const { config, scorecard: card } = status;
  const running = config.enabled === 1;
  const finished = card?.complete === true && !running && card.open_positions === 0;

  return (
    <div>
      <h2 className="page-title">Bot</h2>
      <p className="page-lead">
        Checks prices every 5 minutes and places paper orders, day and night.
      </p>
      {status.traded_sessions.length < 4 && (
        <p className="muted small">
          Trades overnight (8 PM–4 AM ET) and regular hours (9:30 AM–4 PM ET) only, because the free data plan has few quotes in between. It sells everything in the last 30 minutes of each.
        </p>
      )}

      {status.broker === "mock" && (
        <p className="notice">
          Simulated broker: prices are invented, so these results mean nothing. Add Alpaca paper keys to use real quotes.
        </p>
      )}
      {status.setup_problem && <p className="error" role="alert">{status.setup_problem}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {config.last_error && <p className="error" role="alert">Last check failed: {config.last_error}</p>}

      <div className="panel">
        <div className="stat-row">
          <Stat label="Status" value={running ? "Running" : "Stopped"} tone={running ? "gain" : undefined} />
          <Stat label="Session" value={SESSION_LABEL[config.last_session ?? ""] ?? "—"} />
          <Stat label="Last check" value={when(config.last_tick_at)} />
        </div>
        <div className="actions">
          {running ? (
            <button type="button" className="danger" disabled={busy} onClick={() => void act(api.stopBot)}>
              Stop trading now
            </button>
          ) : (
            <>
              {!finished && (
                <button type="button" disabled={busy} onClick={() => void act(() => api.startBot(false))}>
                  {card ? "Resume run" : "Start"}
                </button>
              )}
              {card && (
                <button type="button" className="secondary" disabled={busy} onClick={() => void act(() => api.startBot(true))}>
                  Start a new run
                </button>
              )}
            </>
          )}
        </div>
        <p className="muted small">
          Stopping blocks new orders and cancels open ones. It does not sell positions the bot already holds. After six weeks the bot sells everything and turns itself off.
        </p>
      </div>

      {card?.complete && (
        <p className="notice" role="status">
          <strong>
            {finished ? `This run is finished: ${verdict(card.passing).toLowerCase()}.` : "This run has reached six weeks."}
          </strong>{" "}
          It made {pct(card.net_pct)} after costs
          {card.benchmark_pct != null && `, and holding SPY would have made ${pct(card.benchmark_pct)}`}.
          {running && " The bot is selling what it holds, then it turns itself off."}
          {!running && !finished && " It still holds shares. Press Resume run to let it sell them and finish."}
        </p>
      )}

      {card && (
        <div className="panel">
          <h3>Scorecard</h3>
          <p className="muted small">
            Run started {when(card.started_at)}. Percentages are of the ${card.capital.toLocaleString()} the bot may use.
          </p>
          <div className="stat-row">
            <Stat label="Net profit" value={`${usd(card.total.net_pnl)} (${pct(card.net_pct)})`} tone={tone(card.total.net_pnl)} />
            <Stat label="Holding SPY instead" value={pct(card.benchmark_pct)} tone={tone(card.benchmark_pct)} />
            <Stat label="Largest drawdown" value={usd(card.max_drawdown)} />
            <Stat
              label={`Pass mark: ${card.pass_mark_pct == null ? "beat SPY" : pct(card.pass_mark_pct)}`}
              value={card.passing == null ? "—" : finished ? verdict(card.passing) : `${card.passing ? "Ahead" : "Behind"} so far`}
              tone={card.passing == null ? undefined : card.passing ? "gain" : "loss"}
            />
          </div>
          <div className="table-scroll">
            <table className="table numeric">
              <thead>
                <tr>
                  <th>Opened in</th><th>Closed trades</th><th>Wins</th><th>Before costs</th><th>Assumed cost</th><th>Net</th>
                </tr>
              </thead>
              <tbody>
                {[
                  ...card.sessions.filter((s) => status.traded_sessions.includes(s.session) || s.gross_pnl !== 0 || s.round_trips > 0),
                  { session: "total", ...card.total },
                ].map((s) => (
                  <tr key={s.session} className={s.session === "total" ? "total" : undefined}>
                    <td>{SESSION_LABEL[s.session] ?? "Total"}</td>
                    <td>{s.round_trips}</td>
                    <td>{s.wins}</td>
                    <td>{usd(s.gross_pnl)}</td>
                    <td>{usd(s.cost)}</td>
                    <td className={tone(s.net_pnl)}>{usd(s.net_pnl)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted small">
            Includes {card.open_positions} open position{card.open_positions === 1 ? "" : "s"} at the latest price. Cost is half the bid-ask spread on every fill.
          </p>
        </div>
      )}

      <Reviews />

      <Settings key={String(running)} status={status} disabled={running || busy} onSave={(s) => act(() => api.saveBotSettings(s))} />

      <div className="panel">
        <div className="panel-head">
          <h3>Decision log</h3>
          <label className="check">
            <input type="checkbox" checked={tradesOnly} onChange={(e) => setTradesOnly(e.target.checked)} />
            Trades only
          </label>
        </div>
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr><th>Time</th><th>Session</th><th>Symbol</th><th>Action</th><th>Reason</th><th>Bid / ask</th></tr>
            </thead>
            <tbody>
              {status.decisions.length === 0 && (
                <tr><td colSpan={6} className="muted">Nothing yet. Entries appear once the bot runs while the market is open.</td></tr>
              )}
              {status.decisions.map((d) => (
                <tr key={`${d.decided_at}-${d.symbol}`}>
                  <td className="nowrap">{when(d.decided_at)}</td>
                  <td>{SESSION_LABEL[d.session] ?? d.session}</td>
                  <td>{d.symbol}</td>
                  <td><span className={`tag ${d.action}`}>{d.action}</span></td>
                  <td>{d.reason}</td>
                  <td className="nowrap">{d.bid != null && d.ask != null ? `${d.bid.toFixed(2)} / ${d.ask.toFixed(2)}` : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function Reviews() {
  const [data, setData] = useState<BotReviews | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    // Written once a day, so loading it with the page is enough.
    api.getReviews().then(setData, (e: Error) => setError(e.message));
  }, []);
  if (error) return <p className="error" role="alert">Daily review could not load: {error}</p>;
  if (!data) return null;
  return (
    <div className="panel">
      <h3>Daily review</h3>
      <p className="muted small">
        Claude reads the bot's log after the 4 PM ET close and sums up the day. It cannot trade or change settings, and its wording can be wrong.
      </p>
      {!data.enabled && <p className="muted">Off. It starts once a Claude API key is added.</p>}
      {data.problem && <p className="error" role="alert">Last review: {data.problem}</p>}
      {data.enabled && data.reviews.length === 0 && (
        <p className="muted">Nothing yet. The first one comes after the bot's first trading day.</p>
      )}
      {data.reviews.map((r, i) => (
        <details key={r.id} open={i === 0} className="review">
          <summary>
            {new Date(`${r.trade_date}T12:00:00`).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}
            {" · "}
            <span className={tone(r.figures.net_change)}>{usd(r.figures.net_change)}</span>
            {r.simulated && " · simulated prices"}
          </summary>
          <p>{r.review.headline}</p>
          <p className="muted small">
            {r.figures.buys} buys and {r.figures.sells} sells filled, {r.figures.checks} checks. Run so far: {usd(r.figures.run_net)}.
            {r.emailed && " Emailed."}
          </p>
          <Points title="What it did" points={r.review.what_it_did} none="Nothing." />
          <Points title="Why it held back" points={r.review.why_it_held_back} none="Nothing to report." />
          <Points title="Anything odd" points={r.review.anything_odd} none="Nothing unusual." />
        </details>
      ))}
      {data.enabled && (
        <p className="muted small">
          Claude cost this month: about ${data.spent_usd.toFixed(2)} of the ${data.cap_usd} limit. Reviews pause at the limit; trading does not.
          {!data.email_enabled && " Email is not set up."}
        </p>
      )}
    </div>
  );
}

function Points({ title, points, none }: { title: string; points: string[]; none: string }) {
  return (
    <>
      <h4>{title}</h4>
      {points.length ? <ul>{points.map((p) => <li key={p}>{p}</li>)}</ul> : <p className="muted">{none}</p>}
    </>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <div className="stat">
      <span className="muted">{label}</span>
      <strong className={tone}>{value}</strong>
    </div>
  );
}

function Settings({ status, disabled, onSave }: {
  status: BotStatus;
  disabled: boolean;
  onSave: (s: Record<string, unknown>) => Promise<void>;
}) {
  const c = status.config;
  const [form, setForm] = useState({
    symbols: c.symbols.join(", "),
    max_position_usd: String(c.max_position_usd),
    max_open_positions: String(c.max_open_positions),
    max_orders_per_day: String(c.max_orders_per_day),
    pass_mark_pct: c.pass_mark_pct == null ? "" : String(c.pass_mark_pct),
  });
  const field = (name: keyof typeof form, label: string, type = "number") => (
    <div>
      <label htmlFor={name}>{label}</label>
      <input
        id={name} type={type} step="any" value={form[name]}
        onChange={(e) => setForm({ ...form, [name]: e.target.value })}
      />
    </div>
  );
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void onSave({
      symbols: form.symbols.split(/[\s,]+/).filter(Boolean),
      max_position_usd: Number(form.max_position_usd),
      max_open_positions: Number(form.max_open_positions),
      max_orders_per_day: Number(form.max_orders_per_day),
      pass_mark_pct: form.pass_mark_pct.trim() === "" ? null : Number(form.pass_mark_pct),
    });
  };
  return (
    <form className="panel" onSubmit={submit}>
      <h3>Limits</h3>
      {c.enabled === 1 && <p className="muted small">Stop the bot to change these.</p>}
      <fieldset disabled={disabled}>
        {field("symbols", "Symbols", "text")}
        <div className="grid-2">
          {field("max_position_usd", "Most per position ($)")}
          {field("max_open_positions", "Most open positions")}
          {field("max_orders_per_day", "Most orders per day")}
          {field("pass_mark_pct", "Pass mark (% net). Blank means beat SPY")}
        </div>
        <p className="muted small">
          Half of the daily orders are kept for selling. The other half is shared evenly between the {status.traded_sessions.length} sessions the bot trades. The daily limit never blocks a sale.
        </p>
        <button type="submit">Save limits</button>
      </fieldset>
    </form>
  );
}
