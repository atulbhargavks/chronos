/**
 * Benchmark tasks made from the person's own browsing history.
 * Everything here works on items the product's redaction already produced ({id, title, host, t, time}),
 * so no address, path or query is ever seen, stored or sent. Generation is deterministic: the same history
 * gives the same six search and six recap tasks, whichever model runs them.
 */
export const MIN_PAGES = 12;
export const PICK = 6;

const STOP = new Set(["the", "and", "for", "with", "from", "that", "this", "your", "have", "what", "when", "home", "page", "www", "http", "https", "com", "org", "net", "login", "sign", "new", "best", "free", "online", "official", "site"]);
const words = (text) => (String(text).toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []).filter((w) => !STOP.has(w) && !/^\d+$/.test(w));
const distinct = (list) => [...new Set(list)];

function hash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}
function seeded(seed) {
  let a = seed || 1;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const shuffled = (list, rnd) => {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

const slim = (p) => ({ id: p.id, title: p.title, host: p.host, t: p.t, time: p.time });
const reid = (items, action) => items.map((x, i) => ({ ...slim(x), action: action ?? x.action, id: `e${i + 1}` }));

/** The search tasks: six different kinds of question, each about one real page. */
function searchTasks(pages, rnd) {
  const titleCount = new Map();
  const hostCount = new Map();
  for (const p of pages) {
    titleCount.set(p.title.toLowerCase(), (titleCount.get(p.title.toLowerCase()) ?? 0) + 1);
    hostCount.set(p.host, (hostCount.get(p.host) ?? 0) + 1);
  }
  const used = new Set();
  const order = shuffled(pages, rnd).filter((p) => titleCount.get(p.title.toLowerCase()) === 1);
  const withWords = (n) => order.filter((p) => !used.has(p.id) && distinct(words(p.title)).length >= n);
  const take = (p) => (used.add(p.id), p);
  const out = [];
  const make = (style, hard, p, question, queryWords) => out.push({ style, hard, expectId: take(p).id, question, queryWords: queryWords.map((w) => w.toLowerCase()), note: `${style}: "${p.title.slice(0, 60)}"` });

  // two pages whose titles share their first two distinctive words, but are not the same page
  const near = (() => {
    const byHead = new Map();
    for (const p of order) {
      const w = distinct(words(p.title));
      if (w.length < 3) continue;
      const key = w.slice(0, 2).join(" ");
      byHead.set(key, [...(byHead.get(key) ?? []), p]);
    }
    for (const group of byHead.values()) if (group.length >= 2) return group;
    return null;
  })();

  const styles = ["near", "head", "tail", "host", "reorder", "middle"];
  for (const style of styles) {
    if (style === "host") {
      const p = order.find((x) => !used.has(x.id) && hostCount.get(x.host) === 1);
      if (p) {
        make("host", true, p, `Find the page on ${p.host}`, [p.host, p.host.split(".")[0]]);
        continue;
      }
    }
    if (style === "near" && near && near.every((p) => !used.has(p.id))) {
      const p = near[0];
      const other = new Set(distinct(words(near[1].title)));
      const mine = distinct(words(p.title));
      const extra = mine.find((w) => !other.has(w));
      if (extra) {
        const shared = mine.filter((w) => other.has(w)).slice(0, 2);
        make("near-duplicate", true, p, `Find the page about ${[...shared, extra].join(" ")}`, [extra]);
        continue;
      }
    }
    const p = withWords(style === "middle" || style === "tail" ? 3 : 2)[0] ?? withWords(2)[0] ?? withWords(1)[0];
    if (!p) continue;
    const w = distinct(words(p.title));
    if (style === "tail") make("tail words", false, p, `Find the page about ${w.slice(-3).join(" ")}`, w.slice(-3));
    else if (style === "reorder") make("reordered words", true, p, `I remember ${w.slice(0, 3).reverse().join(", ")}. What was that page?`, w.slice(0, 3));
    else if (style === "middle") make("middle words", false, p, `Which page was I reading about ${w.slice(1, 4).join(" ")}?`, w.slice(1, 4));
    else make("title words", false, p, `Find the page about ${w.slice(0, 3).join(" ")}`, w.slice(0, 3));
  }
  // fill up with plain title questions if the history was too uniform for some styles
  for (const p of order) {
    if (out.length >= PICK) break;
    if (!used.has(p.id)) make("full title", false, p, `Find the page titled ${p.title}`, [p.title]);
  }
  for (const p of shuffled(pages, rnd)) {
    if (out.length >= PICK) break;
    if (!used.has(p.id)) make("full title", false, p, `Find the page titled ${p.title}`, [p.title]);
  }
  return out.slice(0, PICK).map((t, i) => ({ id: `S${i + 1}`, kind: "search", real: true, ...t }));
}

/** The recap tasks: the person's own spaces first (up to three), then runs of consecutive visits. */
function recapTasks(pages, spaces, rnd) {
  const sets = [];
  const eligible = shuffled(spaces.filter((s) => s.items.length >= 2), rnd).slice(0, 3);
  for (const s of eligible) sets.push({ note: "one of your spaces", items: reid(s.items.slice(-15)) });
  const size = Math.min(6, Math.max(2, Math.floor(pages.length / PICK)));
  const chunks = [];
  for (let end = pages.length; end - size >= 0; end -= size) chunks.push(pages.slice(end - size, end));
  for (const c of shuffled(chunks, rnd)) {
    if (sets.length >= PICK) break;
    sets.push({ note: `${size} visits in a row`, items: reid(c, "opened") });
  }
  return sets.slice(0, PICK).map((s, i) => ({
    id: `R${i + 1}`, kind: "recap", real: true, hard: i % 2 === 1, note: s.note,
    items: s.items, lastId: `e${s.items.length}`,
    own: s.items.map((x) => ({ host: x.host, title: x.title })),
    maxSummary: i === 1 ? 120 : undefined,
  }));
}

/**
 * Make the task list from the product's own redacted history: `source = {pages, spaces:[{items}]}`.
 * Returns {tasks, shared} or null when there is too little history (the caller then uses the sample data).
 */
export function generateTasks(source) {
  const pages = (source?.pages ?? []).filter((p) => p.title && p.host);
  if (pages.length < MIN_PAGES) return null;
  const rnd = seeded(hash(pages.map((p) => `${p.title}|${p.host}|${p.t}`).join("\n")));
  const search = searchTasks(pages, rnd);
  const recap = recapTasks(pages, source.spaces ?? [], rnd);
  if (search.length < PICK || recap.length < PICK) return null;
  // every title the model may see, so a score can tell a made-up page from a real one in the history
  const shared = { pages: pages.map(slim) };
  return { tasks: [...search, ...recap], shared };
}
