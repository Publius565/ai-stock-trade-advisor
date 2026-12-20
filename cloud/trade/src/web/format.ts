export const usd = (v: number) =>
  `${v < 0 ? "−" : ""}$${Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const signedUsd = (v: number) => `${v > 0 ? "+" : ""}${usd(v)}`;
export const pct = (v: number | null) => (v == null ? "—" : `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(2)}%`);
export const tone = (v: number | null) => (v == null || v === 0 ? undefined : v > 0 ? "gain" : "loss");
/** A calendar day such as 2026-12-18, without the time zone moving it. */
export const day = (d: string, options: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" }) =>
  new Date(`${d}T12:00:00`).toLocaleDateString(undefined, options);
