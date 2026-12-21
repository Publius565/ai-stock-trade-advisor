import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api, type BotReviews, type BotStatus, type Risk } from "../api";

// The bot only checks every 5 minutes.
const REFRESH_MS = 120_000;

const MIX: Record<Risk, { name: string; text: string }> = {
  conservative: { name: "Conservative", text: "all in the trend part: every stock on the list that is above its 200-day average" },
  moderate: { name: "Moderate", text: "half in the 20 strongest stocks, half in every stock that is above its 200-day average" },
  aggressive: { name: "Aggressive", text: "all in the 20 strongest stocks" },
};

const usd = (v: number) =>
  `${v < 0 ? "−" : ""}$${Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pct = (v: number | null) => (v == null ? "—" : `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(2)}%`);
const tone = (v: number | null) => (v == null || v === 0 ? undefined : v > 0 ? "gain" : "loss");
const when = (s: number | null) =>
  s == null
    ? "never"
    : new Date(s * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const day = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" });

export function BotPage() {
  const [status, setStatus] = useState<BotStatus | null>(null);
  const [tradesOnly, setTradesOnly] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmSell, setConfirmSell] = useState(false);

  const refresh = useCallback(() => api.getBot(tradesOnly).then(setStatus), [tradesOnly]);

  useEffect(() => {
    const load = () => void refresh().catch((e) => setError(e.message));
    load();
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
    setConfirmSell(false);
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
  const { config, scorecard: card, profile } = status;
  const running = config.enabled === 1;
  const selling = config.selling_out === 1;
  const next = MIX[profile.risk_tolerance];

  return (
    <div>
      <h2 className="page-title">Bot</h2>
      <p className="page-lead">
        Buys strong and rising stocks from the <Link to="/research"><u>100 most traded</u></Link>, and updates its holdings once a month.
      </p>
      {status.broker === "mock" && (
        <p className="notice">
          Simulated broker: prices are invented, so these results mean nothing. Add Alpaca paper keys to use real prices.
        </p>
      )}
      {status.setup_problem && <p className="error" role="alert">{status.setup_problem}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {config.last_error && <p className="error" role="alert">Last check failed: {config.last_error}</p>}

      <div className="panel">
        <div className="stat-row">
          <Stat label="Status" value={!running ? "Stopped" : selling ? "Selling everything" : "Running"} tone={running ? "gain" : undefined} />
          <Stat label="Last check" value={when(config.last_tick_at)} />
          {card?.change && (
            <Stat
              label="This month's change"
              value={card.change.status === "done" ? `Finished, ${day(card.change.trade_day)}` : card.change.status === "selling" ? "Selling" : "Buying"}
            />
          )}
        </div>
        {card?.change?.note && <p className="muted small">{card.change.note}</p>}
        <div className="actions">
          {running ? (
            <button type="button" className="danger" disabled={busy} onClick={() => void act(api.stopBot)}>
              Stop trading now
            </button>
          ) : (
            <>
              <button type="button" disabled={busy} onClick={() => void act(() => api.startBot(false))}>
                {selling ? "Carry on selling" : card ? "Resume run" : "Start"}
              </button>
              {card && (
                <button type="button" className="secondary" disabled={busy} onClick={() => void act(() => api.startBot(true))}>
                  Start a new run
                </button>
              )}
            </>
          )}
          {selling && (
            <button type="button" className="secondary" disabled={busy} onClick={() => void act(api.keepStocks)}>
              Keep the stocks and continue the run
            </button>
          )}
          {card && !selling && (
            <button
              type="button"
              className={confirmSell ? "danger" : "secondary"}
              disabled={busy}
              onClick={() => (confirmSell ? void act(api.sellOut) : setConfirmSell(true))}
            >
              {confirmSell ? "Yes, sell everything and end the run" : "Sell everything"}
            </button>
          )}
        </div>
        <p className="muted small">
          Trades on weekdays from 10 AM ET, on the first trading day of each month, or soon after you start. Stopping blocks new orders and cancels open ones, but keeps the stocks it holds.
        </p>
        {!card && (
          <p className="muted small">
            A run needs an empty account. It will invest up to {usd(profile.portfolio_value)} using your {next.name} profile: {next.text}. No more than {(profile.max_position_pct * 100).toFixed(0)}% goes into one stock. Change this on the <Link to="/profile"><u>Profile page</u></Link>.
          </p>
        )}
      </div>

      {card && <Scorecard card={card} gains={status.gains} />}
      <Reviews />

      <div className="panel">
        <div className="panel-head">
          <h3>Decisions</h3>
          <label className="check">
            <input type="checkbox" checked={tradesOnly} onChange={(e) => setTradesOnly(e.target.checked)} />
            Trades only
          </label>
        </div>
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr><th>Time</th><th>Symbol</th><th>Action</th><th>Reason</th></tr>
            </thead>
            <tbody>
              {status.decisions.length === 0 && (
                <tr><td colSpan={4} className="muted">Nothing yet. Entries appear when the bot plans its first change.</td></tr>
              )}
              {status.decisions.map((d) => (
                <tr key={d.id}>
                  <td className="nowrap">{when(d.decided_at)}</td>
                  <td>{d.symbol}</td>
                  <td><span className={`tag ${d.action}`}>{d.action}</span></td>
                  <td>{d.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

export function Scorecard({ card, gains }: { card: NonNullable<BotStatus["scorecard"]>; gains: BotStatus["gains"] }) {
  const unrealized = gains?.unrealized ?? null;
  const realized = gains?.realized ?? null;
  const outside = card.normal && card.close_pct != null && (card.close_pct < card.normal.low_pct || card.close_pct > card.normal.high_pct);
  return (
    <div className="panel">
      <h3>Scorecard</h3>
      <p className="muted small">
        Run started {when(card.started_at)} with ${card.capital.toLocaleString()}, {MIX[card.risk].name} profile: {MIX[card.risk].text}.
      </p>
      <div className="stat-row">
        <Stat label="Value now" value={usd(card.value)} />
        <Stat
          label="Unrealized gain"
          value={unrealized == null ? "—" : `${usd(unrealized)} (${pct(gains?.unrealized_pct ?? null)})`}
          tone={tone(unrealized)}
        />
        <Stat label="Realized profit" value={realized == null ? "—" : usd(realized)} tone={tone(realized)} />
        <Stat label="Largest fall" value={`${card.max_drawdown_pct.toFixed(1)}%`} />
      </div>
      <p className="muted small">
        The unrealized gain is on stocks the bot still holds, against what it paid for them. It is not a profit until they are sold. The realized profit is from stocks sold in this run.
        {gains && unrealized == null && " The unrealized gain is not known right now, because the broker's prices are missing."}
        {gains && realized == null && " The realized profit is not known, because more shares of a stock were sold than bought, as after a stock split."}
      </p>
      {card.last_day ? (
        <>
          <div className="table-scroll">
            <table className="table numeric">
              <thead><tr><th>At the {day(card.last_day)} close</th><th>Since the start</th></tr></thead>
              <tbody>
                <tr className="total"><td>This run</td><td className={tone(card.close_pct)}>{pct(card.close_pct)}</td></tr>
                <tr><td>Holding SPY instead</td><td className={tone(card.spy_pct)}>{pct(card.spy_pct)}</td></tr>
                <tr><td>Holding all 100 stocks equally</td><td className={tone(card.list_pct)}>{pct(card.list_pct)}</td></tr>
                {card.normal && (
                  <tr><td>Normal range after {card.trading_days} trading day{card.trading_days === 1 ? "" : "s"}</td><td>{pct(card.normal.low_pct)} to {pct(card.normal.high_pct)}</td></tr>
                )}
              </tbody>
            </table>
          </div>
          <p className="muted small">
            {card.ahead_of_spy == null ? "" : card.ahead_of_spy ? "Ahead of SPY. " : "Behind SPY. "}
            {outside ? "The result is outside its normal range, so something may be different from the past test. " : ""}
            The normal range is where 9 in 10 periods this long ended in the test on prices from 2017 to 2026. That test made {card.past_test.per_year_pct}% a year, with a worst fall of {card.past_test.worst_drop_pct}%. A few months cannot show whether the strategy beats SPY.
          </p>
        </>
      ) : (
        <p className="muted">The comparison with SPY appears after the first close.</p>
      )}
      <p className="muted small">Dividends are not counted, for the run or for SPY: Alpaca's paper accounts do not pay them.</p>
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
        Claude reads the day's figures after the 4 PM ET close and sums them up. It cannot trade or change settings, and its wording can be wrong.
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
            {r.figures.holdings} stocks held, {r.figures.buys} bought, {r.figures.sells} sold. Run so far: {usd(r.figures.run_net)}.
            {r.emailed && " Emailed."}
          </p>
          <Points title="What moved it" points={r.review.what_moved_it} none="Nothing stood out." />
          <Points title="What it did" points={r.review.what_it_did} none="No trades, as on most days." />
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
