import { linesOf, plain, TOPICS } from "./index";
import type { Topic } from "./types";

/** Runs in the browser over the text already loaded. No request, no AI, no cost. */

const FILLER = new Set(
  ("a an and are about be can could did do does for from get had has have how i if in into is it its me my of on or our " +
    "should so that the their them then there these they this to was we were what when where which who why will with would you your " +
    "am any anything didnt doesnt dont im isnt much not often wont").split(" "),
);
const MAX_WORDS = 12;
const WEIGHT = { title: 10, terms: 6, body: 1 };

const isNumber = (w: string) => /^[0-9]+$/.test(w);
/** "$10" and "200-day" become 10, 200 and day. A code name such as trade_orders stays one word. */
const split = (text: string) =>
  text.toLowerCase().replace(/(?<=[a-z])['’](?=[a-z])/g, "").replace(/\be-mail/g, "email").match(/[a-z0-9]+(?:_[a-z0-9]+)*/g) ?? [];
/** The words of a topic. A code name can also be found by its parts. */
const wordsOf = (text: string) => split(text).flatMap((w) => (w.includes("_") ? [w, ...w.split("_")] : [w]));

/** Cuts an ending, so that "picks" finds "picked". What is left still begins the word as typed. */
function stem(word: string): string {
  for (const ending of ["ing", "ed", "es", "s"]) {
    if (word.endsWith(ending) && !word.endsWith("ss") && word.length - ending.length >= 4) return word.slice(0, -ending.length);
  }
  return word.length === 4 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;
}

/** The parts of a question that are worth looking for. */
export function searchWords(query: string): string[] {
  const all = split(query);
  const useful = all.filter((w) => !FILLER.has(w) && (w.length > 1 || isNumber(w)));
  return [...new Set((useful.length ? useful : all).map(stem))].slice(0, MAX_WORDS);
}

/** The start of a word is enough, but 10 must not find 100. */
const fits = (word: string, wanted: string) => (isNumber(wanted) ? word === wanted : word.startsWith(wanted));
const has = (words: string[], wanted: string) => words.some((w) => fits(w, wanted));

type Entry = { topic: Topic; title: string[]; terms: string[]; lines: Array<{ text: string; words: string[] }> };

/** Paragraphs are cut into sentences, so that a result shows the one that matched. */
const sentences = (line: string) => line.split(/(?<=[.?!]) +(?=[A-Z])/);

const prepare = (topics: Topic[]): Entry[] =>
  topics.map((topic) => ({
    topic,
    title: wordsOf(topic.title),
    terms: topic.terms.flatMap(wordsOf),
    lines: linesOf(topic.body).flatMap(sentences).map((text) => ({ text, words: wordsOf(text) })),
  }));
const ENTRIES = prepare(TOPICS);

export type Hit = { topic: Topic; line: string };

/**
 * Topics that hold every word, best first: words in the title count most, then index terms, then
 * text. When none holds them all, the ones that come closest, and `all` is false.
 */
export function search(query: string, entries: Entry[] = ENTRIES): { hits: Hit[]; all: boolean } {
  const words = searchWords(query);
  if (!words.length) return { hits: [], all: true };
  const phrase = words.join(" ");
  const scored = entries.map((e) => {
    let found = 0;
    let score = 0;
    for (const w of words) {
      const points =
        (has(e.title, w) ? WEIGHT.title : 0) + (has(e.terms, w) ? WEIGHT.terms : 0) + (e.lines.some((l) => has(l.words, w)) ? WEIGHT.body : 0);
      if (points) found += 1;
      score += points;
    }
    if ([e.topic.title, ...e.topic.terms].some((t) => searchWords(t).join(" ") === phrase)) score += WEIGHT.title;
    const matches = (l: Entry["lines"][number]) => words.filter((w) => has(l.words, w)).length;
    const best = e.lines.reduce((a, b) => (matches(b) > matches(a) ? b : a), e.lines[0]!);
    return { topic: e.topic, line: best.text, found, score };
  });
  const full = scored.filter((s) => s.found === words.length);
  const rows = full.length ? full : scored.filter((s) => s.found > 0 && s.found >= words.length / 2);
  // Sorting keeps the order of the contents between equals.
  rows.sort((a, b) => b.found - a.found || b.score - a.score);
  return { hits: rows.map(({ topic, line }) => ({ topic, line })), all: full.length > 0 };
}

/** A text cut where the words that were searched for begin and end, to mark them. */
export function markWords(text: string, query: string): Array<{ text: string; hit: boolean }> {
  const words = searchWords(query);
  const hit = (part: string) => words.some((w) => fits(part.toLowerCase(), w));
  return plain(text)
    .split(/([A-Za-z0-9_]+)/)
    .flatMap((part) => (hit(part) ? [part] : part.split(/([A-Za-z0-9]+)/)))
    .filter(Boolean)
    .map((part) => ({ text: part, hit: hit(part) }));
}
