/** Company names and links for stock symbols. Used by the pages and by the emails, so both read the same. */

/** Company names by symbol. */
export type Names = Record<string, string>;

/** Funds are never on the monthly list, so the one the app compares with is named here. */
export const FUND_NAMES: Names = { SPY: "S&P 500 index fund" };

/** What the simulated broker's companies are called. A real page with the same symbol is not theirs. */
export const INVENTED = "Invented Company";

/**
 * A page that says what the company does. This site needs only the symbol, dots included. Google
 * Finance also wants the exchange, which the app does not store, and shows an error without it.
 */
export function stockPage(symbol: string, name?: string): string | null {
  if (!/^[A-Z]{1,5}(\.[A-Z])?$/.test(symbol) || name?.startsWith(INVENTED)) return null;
  return `https://stockanalysis.com/stocks/${symbol.toLowerCase()}/`;
}

const SHARE_TYPE =
  /[\s,-]+(Class [A-Z]\b|Series [A-Z]\b|Common (Stock|Shares?|Units?)\b|Ordinary Shares?\b|Capital Stock\b|American Depositary\b|Depositary\b|Sponsored\b|ADS\b|ADR\b|New York Regist|Registered Shares?\b|Subordinate Voting\b).*$/i;
const LEGAL_FORM = /,?\s+(Inc|Incorporated|Corp|Corporation|Ltd|Limited|P\.?L\.?C|N\.?V|S\.?A|SE|LLC|L\.?P)\.?$/i;

/** "Palo Alto Networks, Inc. Common Stock" is "Palo Alto Networks". */
export function shortName(name: string): string {
  const company = name.trim().replace(SHARE_TYPE, "").replace(/\s+\(The\)$/i, "");
  return company.replace(LEGAL_FORM, "") || name.trim();
}

/** Capitals that are normally words in a sentence, though each is also a symbol. */
const WORDS = new Set(["A", "I", "AI", "AM", "PM", "ET", "US", "USD", "CEO", "IT", "ON", "ALL", "MA"]);
/** They count as a stock in "PM (+$42.10)" or "PM +3%", and in the bot's own note: "1 not finished. PM: did not fill". */
const isStock = (before: string, after: string) =>
  (/^ \(?[+\-−]\$?\d/.test(after) && !/\d $/.test(before)) || (after.startsWith(": ") && /(^|[.;] )$/.test(before));
/** Not the C in "Class C", nor a part of an address or of "T+1". "GOOG/GOOGL" is two symbols. */
const SYMBOL = /(?<![\w.$&-]|(?:^|[^A-Z])\/|Class |Series )[A-Z]{1,5}(?:\.[A-Z])?(?![\w&-]|\+\d|\/(?![A-Z]))/g;

/** Whether a text gives the name itself, as "Nvidia (NVDA)" does. "Strategy" is not in "the strategy", nor "Block" in "Blocked". */
const hasName = (text: string, name: string, before: string) =>
  name.toLowerCase().split(/\W+/).includes(/(\w+) \($/.exec(before)?.[1]?.toLowerCase() ?? " ") ||
  text.split(name).some((_, i, all) => i > 0 && !/\w$/.test(all[i - 1]!) && !/^\w/.test(all[i]!));

/** `name` is set where it should be shown: the first time, unless the text says it itself. */
export type Part = string | { symbol: string; name?: string };

/**
 * Splits text at the stock symbols the app knows. The text is Claude's or from a log, so nothing in
 * it can add a link: only symbols in `names` count, and the address is always made by stockPage.
 * Pass the same `seen` for texts that are read together, so each name is given once.
 */
export function findStocks(text: string, names: Names, seen = new Set<string>()): Part[] {
  const parts: Part[] = [];
  let end = 0;
  for (const match of text.matchAll(SYMBOL)) {
    const symbol = match[0];
    const after = match.index + symbol.length;
    if (!Object.hasOwn(names, symbol)) continue;
    if (WORDS.has(symbol) && !isStock(text.slice(Math.max(0, match.index - 2), match.index), text.slice(after, after + 5))) continue;
    const name = names[symbol]!;
    const named = seen.has(symbol) || hasName(text, name, text.slice(Math.max(0, match.index - 40), match.index));
    // The usual "SPY's -0.9%" stays short. The next mention gives the fund's name.
    const show = !named && !(symbol in FUND_NAMES && /^['’]/.test(text.slice(after, after + 1)));
    if (named || show) seen.add(symbol);
    if (match.index > end) parts.push(text.slice(end, match.index));
    // "MRNA (+$112.94)" becomes "MRNA Moderna (+$112.94)": no brackets next to or inside others.
    const bracketed = text.startsWith(" (", after) || text.lastIndexOf("(", match.index) > text.lastIndexOf(")", match.index);
    parts.push(show ? { symbol, name: bracketed ? name : `(${name})` } : { symbol });
    end = after;
  }
  if (end < text.length) parts.push(text.slice(end));
  return parts;
}
