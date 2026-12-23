import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, NavLink, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { buildIndex, SECTIONS, topicById, TOPICS } from "../help";
import { markWords, search } from "../help/search";
import type { Block, Topic } from "../help/types";

const INDEX = buildIndex();

/** /help is the contents, /help?q= the search results, /help/index the index, /help/<id> one topic. */
export function HelpPage() {
  const id = (useParams()["*"] ?? "").replace(/\/+$/, "");
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const query = id ? "" : (params.get("q") ?? "");
  const [text, setText] = useState(query);
  const top = useRef<HTMLHeadingElement>(null);
  const shown = useRef(id);

  // The box follows the address, so Back brings a search back and a link clears it.
  useEffect(() => setText(query), [id, query]);

  // A new topic starts at its top, for the eye and for a screen reader.
  useEffect(() => {
    if (shown.current === id) return;
    shown.current = id;
    window.scrollTo(0, 0);
    // Not while someone is typing in the search box.
    if (!query) top.current?.focus({ preventScroll: true });
  }, [id, query]);

  const onSearch = (value: string) => {
    setText(value);
    // Typing changes one entry in the browser's history, not one for each letter. Back then leads to where the search began.
    navigate(value.trim() ? `/help?q=${encodeURIComponent(value)}` : "/help", { replace: !!query });
  };

  const topic = topicById(id);
  return (
    <div className="help">
      <h2 className="page-title" ref={top} tabIndex={-1}>Help</h2>
      <p className="page-lead">How Agent Green works, what it uses and where.</p>
      <div className="help-search" role="search">
        <label htmlFor="help-search">Search Help</label>
        <input
          id="help-search" type="search" value={text} maxLength={100} autoComplete="off"
          placeholder="Try: how does the bot pick stocks" onChange={(e) => onSearch(e.target.value)}
        />
        <p className="small"><Link to="/help"><u>Contents</u></Link> · <Link to="/help/index"><u>Index A to Z</u></Link></p>
      </div>
      {query.trim() ? <Results query={query} />
        : id === "" ? <Contents />
        : id === "index" ? <Index />
        : topic ? <TopicView key={topic.id} topic={topic} />
        : <p className="panel">There is no Help page at this address. Try the <Link to="/help"><u>contents</u></Link> or the search.</p>}
    </div>
  );
}

function Contents() {
  return (
    <div className="help-contents">
      {SECTIONS.map((s, i) => (
        <section key={s.title} className="panel">
          <h3>{i + 1}. {s.title}</h3>
          <p className="muted small">{s.about}</p>
          <ul>
            {s.topics.map((t) => <li key={t.id}><Link to={`/help/${t.id}`}><u>{t.title}</u></Link></li>)}
          </ul>
        </section>
      ))}
    </div>
  );
}

function Results({ query }: { query: string }) {
  const { hits, all } = search(query);
  return (
    <div className="panel">
      <p className="muted small" role="status">
        {!hits.length ? "Nothing found. Try another word, or look in the index."
          : all ? `${hits.length} topic${hits.length === 1 ? "" : "s"} found`
          : "No topic has all of these words. The closest:"}
      </p>
      {hits.map(({ topic, line }) => (
        <div key={topic.id} className="help-hit">
          <Link to={`/help/${topic.id}`}><strong><Marked text={topic.title} query={query} /></strong></Link>
          <p className="muted small"><Marked text={line} query={query} /></p>
        </div>
      ))}
    </div>
  );
}

const Marked = ({ text, query }: { text: string; query: string }) =>
  markWords(text, query).map((part, i) => (part.hit ? <mark key={i}>{part.text}</mark> : part.text));

function Index() {
  return (
    <div className="panel">
      <h3>Index</h3>
      <div className="help-index">
        {INDEX.map(({ letter, entries }) => (
          <section key={letter}>
            <h4>{letter}</h4>
            <ul>
              {entries.map(({ term, topics }) => (
                <li key={term}>
                  {topics.length === 1 ? <Link to={`/help/${topics[0]!.id}`}><u>{term}</u></Link> : (
                    <>{term}: {topics.map((t, i) => <span key={t.id}>{i > 0 && ", "}<Link to={`/help/${t.id}`}><u>{t.title}</u></Link></span>)}</>
                  )}
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}

function TopicView({ topic }: { topic: Topic }) {
  const [open, setOpen] = useState(false); // only on a phone: wider screens always show the contents
  const at = TOPICS.indexOf(topic);
  const before = TOPICS[at - 1];
  const after = TOPICS[at + 1];
  return (
    <div className="help-topic">
      <nav className={open ? "open" : undefined} aria-label="Help contents">
        <button type="button" className="secondary" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Hide contents" : "Show contents"}
        </button>
        <div>
          {SECTIONS.map((s) => (
            <section key={s.title}>
              <h4>{s.title}</h4>
              {s.topics.map((t) => <NavLink key={t.id} to={`/help/${t.id}`}>{t.title}</NavLink>)}
            </section>
          ))}
        </div>
      </nav>
      <article className="panel">
        <p className="muted small">{SECTIONS.find((s) => s.topics.includes(topic))?.title}</p>
        <h3>{topic.title}</h3>
        {topic.body.map((b, i) => <BlockView key={i} block={b} />)}
        <p className="help-next">
          {before && <Link to={`/help/${before.id}`}>← <u>{before.title}</u></Link>}
          {after && <Link to={`/help/${after.id}`}><u>{after.title}</u> →</Link>}
        </p>
      </article>
    </div>
  );
}

function BlockView({ block }: { block: Block }) {
  if (typeof block === "string") return <p><Rich text={block} /></p>;
  if ("code" in block) return <pre><code>{block.code}</code></pre>;
  if ("table" in block) {
    const { head, rows } = block.table;
    return (
      <div className="table-scroll">
        <table className="table">
          <thead><tr>{head.map((h) => <th key={h}>{h}</th>)}</tr></thead>
          <tbody>
            {rows.map((r) => <tr key={r[0]}>{r.map((c, i) => <td key={head[i]}><Rich text={c} /></td>)}</tr>)}
          </tbody>
        </table>
      </div>
    );
  }
  const items = ("list" in block ? block.list : block.steps).map((x) => <li key={x}><Rich text={x} /></li>);
  return "list" in block ? <ul>{items}</ul> : <ol>{items}</ol>;
}

/** **bold**, `code` and [words](topic-id). Everything else is shown as it is, never as HTML. */
function Rich({ text }: { text: string }): ReactNode {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([a-z-]+\))/).map((part, i) => {
    const link = /^\[([^\]]+)\]\(([a-z-]+)\)$/.exec(part);
    if (link) return <Link key={i} to={`/help/${link[2]}`}><u>{link[1]}</u></Link>;
    if (/^\*\*.+\*\*$/.test(part)) return <strong key={i}>{part.slice(2, -2)}</strong>;
    if (/^`.+`$/.test(part)) return <code key={i}>{part.slice(1, -1)}</code>;
    return part;
  });
}
