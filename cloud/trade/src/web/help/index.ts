import { AI } from "./ai";
import { PROBLEMS } from "./problems";
import { RESULTS } from "./results";
import { RUNNING } from "./running";
import { SAFETY } from "./safety";
import { STACK } from "./stack";
import { START } from "./start";
import { TRADING } from "./trading";
import type { Block, Section, Topic } from "./types";

/** The table of contents, in reading order. */
export const SECTIONS: Section[] = [START, TRADING, RESULTS, AI, STACK, SAFETY, PROBLEMS, RUNNING];
export const TOPICS: Topic[] = SECTIONS.flatMap((s) => s.topics);
export const topicById = (id: string) => TOPICS.find((t) => t.id === id);

/** The words of a text, without the marks for bold, code and links. */
export const plain = (text: string) =>
  text.replace(/\[([^\]]+)\]\([a-z-]+\)/g, "$1").replace(/\*\*([^*]+)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1");

/** A topic as separate lines: one for each paragraph, list item and table row. */
export const linesOf = (body: Block[]): string[] =>
  body.flatMap((b) => {
    if (typeof b === "string") return [b];
    if ("list" in b) return b.list;
    if ("steps" in b) return b.steps;
    if ("table" in b) return b.table.rows.map((r) => r.join(" · "));
    return b.code.split("\n");
  }).map(plain);

export type IndexEntry = { term: string; topics: Topic[] };

/** A to Z, from the terms on each topic, so there is no second list to keep up. */
export function buildIndex(topics: Topic[] = TOPICS): Array<{ letter: string; entries: IndexEntry[] }> {
  const byTerm = new Map<string, IndexEntry>();
  for (const topic of topics) {
    for (const term of [topic.title, ...topic.terms]) {
      const entry = byTerm.get(term.toLowerCase()) ?? { term, topics: [] };
      if (!entry.topics.includes(topic)) entry.topics.push(topic);
      byTerm.set(term.toLowerCase(), entry);
    }
  }
  const letters = new Map<string, IndexEntry[]>();
  for (const entry of [...byTerm.values()].sort((a, b) => a.term.localeCompare(b.term, "en", { sensitivity: "base" }))) {
    const first = entry.term[0]!.toUpperCase();
    const letter = /[A-Z]/.test(first) ? first : "0–9";
    letters.set(letter, [...(letters.get(letter) ?? []), entry]);
  }
  return [...letters].map(([letter, entries]) => ({ letter, entries })).sort((a, b) => a.letter.localeCompare(b.letter, "en"));
}
