/**
 * Help is plain data, so the page, the index, the search and the tests all read the same text.
 * This repository is public, and so is everything here: no addresses of the hosted app, account
 * IDs, email addresses, keys or known weaknesses.
 *
 * In any text, **bold**, `code` and [words](topic-id) work. A link goes to another Help topic.
 */
export type Block =
  | string
  | { list: string[] }
  | { steps: string[] }
  | { table: { head: string[]; rows: string[][] } }
  | { code: string };

export type Topic = {
  /** The end of its address: /help/<id>. */
  id: string;
  title: string;
  /** Words to find it by, in the index and in search. Everyday words too, not only the app's own. */
  terms: string[];
  body: Block[];
};

export type Section = { title: string; about: string; topics: Topic[] };
