import { apply, tabsOf } from "./state.js";
import { domainOf } from "./url.js";

const GAP = 30 * 60_000;
const label = (e) => e.title || domainOf(e.url) || e.url || "a page";
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

export const eventsFor = (events, keys) => (keys ? events.filter((e) => e.tab && keys.has(e.tab)) : events);

/** Drop events about a tab while it was on a hidden page. `start` is the state before the first event. */
export function visibleEvents(events, hidden, start) {
  const urls = new Map(start ? tabsOf(start).map((t) => [t.key, t.url]) : []);
  return events.filter((e) => {
    if (!e.tab) return true;
    if (e.url) urls.set(e.tab, e.url);
    return !hidden(urls.get(e.tab));
  });
}

/** Sites often show a temporary title ("Just a moment...") first; keep the latest one per page. */
function latestTitles(events) {
  const urlOf = new Map();
  const titles = new Map();
  for (const e of events) {
    if (e.url && e.tab) urlOf.set(e.tab, e.url);
    const title = e.type === "tab.update" ? e.patch?.title : e.title;
    if (title && urlOf.has(e.tab)) titles.set(urlOf.get(e.tab), title);
  }
  return titles;
}

/**
 * Plain recap of the last stretch of activity. Only states what was observed,
 * never why the user did it.
 */
export function recap(events, keys) {
  const all = eventsFor(events, keys);
  const mine = all.filter((e) => ["tab.open", "tab.navigate", "tab.activate", "tab.close"].includes(e.type));
  if (!mine.length) return { from: null, lastAt: null, lines: ["No recorded activity yet."] };
  let start = mine.length - 1;
  while (start > 0 && mine[start].t - mine[start - 1].t <= GAP) start--;
  const recent = mine.slice(start);
  const titles = latestTitles(all);
  const name = (e) => titles.get(e.url) ?? label(e);
  const of = (type) => recent.filter((e) => e.type === type);
  const visited = recent.filter((e) => e.type !== "tab.close" && e.url);
  const pages = [...new Map(visited.map((e) => [e.url, name(e)])).values()];
  const switches = of("tab.activate");
  const lines = [];
  if (pages.length) {
    const more = pages.length > 5 ? `, and ${pages.length - 5} more` : "";
    lines.push(`${plural(pages.length, "page")}: ${pages.slice(0, 5).join("; ")}${more}.`);
  }
  if (switches.length) lines.push(`Switched tabs ${plural(switches.length, "time")}.`);
  const last = switches.at(-1) ?? visited.at(-1);
  if (last) lines.push(`Last page you were on: ${name(last)}.`);
  if (!lines.length) lines.push(`Closed ${plural(of("tab.close").length, "tab")}.`);
  return { from: recent[0].t, lastAt: recent.at(-1).t, lines };
}

const describe = {
  "tab.open": (e) => `Opened ${label(e)}`,
  "tab.navigate": (e) => `Went to ${label(e)}`,
  "tab.activate": (e) => `Switched to ${label(e)}`,
  "tab.close": (e) => `Closed ${label(e)}`,
};

/** Frames for replaying how tabs changed. `keys` limits it to one workspace. */
export function replay(start, events, keys, hidden = () => false) {
  const frames = [];
  let state = start;
  for (const e of events) {
    state = apply(state, e);
    if (!describe[e.type] || (keys && !keys.has(e.tab)) || hidden(e.url)) continue;
    frames.push({ seq: e.seq, t: e.t, text: describe[e.type](e), state });
  }
  // Only the frames that will be shown are expanded.
  return frames.slice(-500).map(({ seq, t, text, state }) => {
    const active = new Set(state.windows.map((w) => w.active));
    const tabs = tabsOf(state)
      .filter((x) => (!keys || keys.has(x.key)) && !hidden(x.url))
      .map((x) => ({ title: x.title || x.url, active: active.has(x.key) }));
    return { seq, t, text, tabs };
  });
}

/** How long each tab was open, for drawing the timeline. `start` is the state before the first event. */
export function spans(events, until, hidden = () => false, start, since = events[0]?.t ?? until) {
  const open = new Map();
  // Tabs already open when the kept history begins.
  for (const t of start ? tabsOf(start) : []) {
    if (!hidden(t.url)) open.set(t.key, { url: t.url, title: t.title || domainOf(t.url), site: domainOf(t.url), from: since, to: until });
  }
  const done = [];
  for (const e of events) {
    if ((e.type === "tab.open" || e.type === "tab.navigate") && hidden(e.url)) {
      if (open.has(e.tab)) done.push({ ...open.get(e.tab), to: e.t });
      open.delete(e.tab);
    } else if (e.type === "tab.open" || e.type === "tab.navigate") {
      const old = open.get(e.tab);
      open.set(e.tab, { url: e.url, title: label(e), site: domainOf(e.url), from: old?.from ?? e.t, to: until });
    } else if (e.type === "tab.close" && open.has(e.tab)) {
      done.push({ ...open.get(e.tab), to: e.t });
      open.delete(e.tab);
    }
  }
  const titles = latestTitles(events);
  return [...done, ...open.values()]
    .sort((a, b) => a.from - b.from)
    .map(({ url, ...s }) => ({ ...s, title: titles.get(url) ?? s.title }));
}
