import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { day, pct } from "./format";
import { axisTicks, type Point, type Tally } from "./results";

const LINES = [
  { key: "run", name: "This run", color: "var(--chart-run)" },
  { key: "spy", name: "Holding SPY", color: "var(--chart-spy)" },
  { key: "list", name: "All 100 equally", color: "var(--chart-list)" },
] as const;

const HEIGHT = 260;
const EDGE = { top: 12, right: 14, bottom: 26, left: 52 };

/** Percent gained since the start of the period, one point per close. */
export function ReturnLines({ points }: { points: Point[] }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [selected, setPicked] = useState<number | null>(null);

  useLayoutEffect(() => {
    setWidth(box.current!.clientWidth);
    const observer = new ResizeObserver(([entry]) => setWidth(entry!.contentRect.width));
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, []);
  useEffect(() => setPicked(null), [points]);

  const last = points.length - 1;
  // A shorter period can arrive while a later point is still selected.
  const picked = selected != null && selected <= last ? selected : null;
  const ticks = axisTicks(points.flatMap((p) => [p.run, p.spy ?? 0, p.list ?? 0]));
  const low = ticks[0]!;
  const high = ticks.at(-1)!;
  const plotWidth = Math.max(0, width - EDGE.left - EDGE.right);
  const x = (i: number) => EDGE.left + (i / last) * plotWidth;
  const y = (v: number) => EDGE.top + ((high - v) / (high - low)) * (HEIGHT - EDGE.top - EDGE.bottom);
  const decimals = [0, 1].find((d) => ticks.every((t) => Number(t.toFixed(d)) === t)) ?? 2;
  const name = (i: number) => (points[i]!.day ? day(points[i]!.day!) : "Start");

  const wanted = Math.max(2, Math.min(last + 1, Math.floor(plotWidth / 90)));
  const dates = [...new Set(Array.from({ length: wanted }, (_, k) => Math.round((k / (wanted - 1)) * last)))];

  const point = (e: PointerEvent<SVGSVGElement>) => {
    const at = e.clientX - e.currentTarget.getBoundingClientRect().left;
    setPicked(Math.max(0, Math.min(last, Math.round(((at - EDGE.left) / plotWidth) * last))));
  };
  const key = (e: KeyboardEvent) => {
    const now = picked ?? last;
    const next = { ArrowLeft: now - 1, ArrowRight: now + 1, Home: 0, End: last }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    setPicked(Math.max(0, Math.min(last, next)));
  };

  return (
    <div className="chart" ref={box}>
      <ul className="legend">
        {LINES.map((l) => (
          <li key={l.key}>
            <span className="line-key" style={{ background: l.color }} />
            {l.name} <strong>{pct(points[last]![l.key])}</strong>
          </li>
        ))}
      </ul>
      {width > 0 && (
        <svg
          width={width}
          height={HEIGHT}
          role="img"
          tabIndex={0}
          aria-label={`Line chart from ${name(0)} to ${name(last)}. ${LINES.map((l) => `${l.name} ${pct(points[last]![l.key])}`).join(", ")}. The table below has the figures.`}
          onPointerMove={point}
          onPointerDown={point}
          onPointerLeave={() => setPicked(null)}
          onFocus={() => setPicked((p) => p ?? last)}
          onBlur={() => setPicked(null)}
          onKeyDown={key}
        >
          {ticks.map((t) => (
            <g key={t}>
              <line x1={EDGE.left} x2={width - EDGE.right} y1={y(t)} y2={y(t)} className={t === 0 ? "axis zero" : "axis"} />
              <text x={EDGE.left - 8} y={y(t)} dy="0.32em" textAnchor="end">{t < 0 ? "−" : ""}{Math.abs(t).toFixed(decimals)}%</text>
            </g>
          ))}
          {dates.map((i) => (
            <text key={i} x={x(i)} y={HEIGHT - 6} textAnchor={i === 0 ? "start" : i === last ? "end" : "middle"}>{name(i)}</text>
          ))}
          {picked != null && <line x1={x(picked)} x2={x(picked)} y1={EDGE.top} y2={HEIGHT - EDGE.bottom} className="crosshair" />}
          {/* The run is drawn last, so it stays on top. */}
          {[...LINES].reverse().map((l) => {
            const known = points.flatMap((p, i) => (p[l.key] == null ? [] : [{ i, v: p[l.key]! }]));
            const dot = known.find((k) => k.i === (picked ?? known.at(-1)?.i));
            return (
              <g key={l.key}>
                <polyline points={known.map((k) => `${x(k.i)},${y(k.v)}`).join(" ")} fill="none" stroke={l.color} className="line" />
                {dot && <circle cx={x(dot.i)} cy={y(dot.v)} r={4} fill={l.color} className="dot" />}
              </g>
            );
          })}
        </svg>
      )}
      {picked != null && (
        <div
          className="tooltip"
          style={x(picked) > width / 2 ? { right: width - x(picked) + 12 } : { left: x(picked) + 12 }}
        >
          <span className="muted">{name(picked)}</span>
          {LINES.map((l) => (
            <div key={l.key}>
              <span className="line-key" style={{ background: l.color }} />
              <strong>{pct(points[picked]![l.key])}</strong> <span className="muted">{l.name}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const RADIUS = 46;
const ROUND = 2 * Math.PI * RADIUS;
const GAP = 3;

/** One share of successes. The counts sit beside it, so color is never the only clue. */
export function Donut(props: { title: string; tally: Tally; good: string; bad: string; even?: string; note?: string; empty: string }) {
  const { title, tally, good, bad, even = "No change", note, empty } = props;
  const parts = [
    { name: good, mark: "▲", count: tally.good, color: "var(--chart-good)" },
    { name: bad, mark: "▼", count: tally.bad, color: "var(--chart-bad)" },
    { name: even, mark: "●", count: tally.even, color: "var(--chart-even)" },
  ].filter((p, i) => i < 2 || p.count > 0);
  const total = parts.reduce((t, p) => t + p.count, 0);
  const share = (count: number) => Math.round((count / total) * 100);
  const gap = parts.filter((p) => p.count > 0).length > 1 ? GAP : 0;
  let from = 0;
  return (
    <div className="panel donut">
      <h3>{title}</h3>
      {total === 0 ? (
        <p className="muted small">{empty}</p>
      ) : (
        <div className="donut-body">
          <svg
            viewBox="0 0 120 120"
            role="img"
            aria-label={`${title}: ${parts.map((p) => `${p.count} ${p.name.toLowerCase()}`).join(", ")}. ${share(tally.good)}% ${good.toLowerCase()}.`}
          >
            {parts.filter((p) => p.count > 0).map((p) => {
              const length = (p.count / total) * ROUND;
              const offset = -from;
              from += length;
              return (
                <circle
                  key={p.name} cx={60} cy={60} r={RADIUS} fill="none" stroke={p.color} strokeWidth={14}
                  strokeDasharray={`${Math.max(1, length - gap)} ${ROUND}`} strokeDashoffset={offset} transform="rotate(-90 60 60)"
                >
                  <title>{`${p.name}: ${p.count} of ${total} (${share(p.count)}%)`}</title>
                </circle>
              );
            })}
            <text x={60} y={60} dy="0.35em" textAnchor="middle">{share(tally.good)}%</text>
          </svg>
          <ul>
            {parts.map((p) => (
              <li key={p.name}>
                <span aria-hidden="true" style={{ color: p.color }}>{p.mark}</span> <strong>{p.count.toLocaleString()}</strong> {p.name.toLowerCase()}
              </li>
            ))}
          </ul>
        </div>
      )}
      {note && <p className="muted small">{note}</p>}
    </div>
  );
}
