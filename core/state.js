import { isRestorable, normalizeUrl, isExcluded, sanitizeUrl } from "./url.js";

/*
 * state = { windows: [{ key, wstate, bounds, active, tabs: [{ key, url, title, pinned, group, scrollY }] }],
 *           groups: { key: { title, color, collapsed } } }
 */
export const emptyState = () => ({ windows: [], groups: {} });
export const tabsOf = (state) => state.windows.flatMap((w) => w.tabs);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const keysOf = (w) => w.tabs.map((t) => t.key);

/** The state without excluded sites. For display and actions only: never store the result. */
export const visibleState = (state, excluded) => ({
  groups: state.groups,
  windows: state.windows
    .map((w) => ({ ...w, tabs: w.tabs.filter((t) => !isExcluded(t.url, excluded)) }))
    .filter((w) => w.tabs.length),
});

/** Apply one event. Never mutates the input. Events for unknown things are ignored. */
export function apply(state, e) {
  let { windows, groups } = state;
  const editWindow = (match, fn) => {
    if (windows.some(match)) windows = windows.map((w) => (match(w) ? fn(w) : w));
  };
  const holds = (key) => (w) => w.tabs.some((t) => t.key === key);
  const editTab = (key, patch) =>
    editWindow(holds(key), (w) => ({ ...w, tabs: w.tabs.map((t) => (t.key === key ? { ...t, ...patch } : t)) }));

  switch (e.type) {
    case "window.open":
      if (!windows.some((w) => w.key === e.win)) {
        windows = [...windows, { key: e.win, wstate: e.wstate, bounds: e.bounds, active: null, tabs: [] }];
      }
      break;
    case "window.close":
      windows = windows.filter((w) => w.key !== e.win);
      break;
    case "window.update":
      editWindow((w) => w.key === e.win, (w) => ({ ...w, wstate: e.wstate, bounds: e.bounds }));
      break;
    case "tab.open":
      editWindow((w) => w.key === e.win, (w) => ({ ...w, tabs: [...w.tabs, e.data] }));
      break;
    case "tab.close":
      editWindow(holds(e.tab), (w) => ({ ...w, tabs: w.tabs.filter((t) => t.key !== e.tab) }));
      break;
    case "tab.navigate":
      editTab(e.tab, { url: e.url, title: e.title, scrollY: 0 });
      break;
    case "tab.update":
      editTab(e.tab, e.patch);
      break;
    case "tabs.order": {
      // All affected windows change together, so a tab moving between them is never lost.
      const all = new Map(tabsOf(state).map((t) => [t.key, t]));
      const claimed = new Set(Object.values(e.orders).flat());
      editWindow(
        (w) => w.key in e.orders || w.tabs.some((t) => claimed.has(t.key)),
        (w) => ({
          ...w,
          tabs: w.key in e.orders ? e.orders[w.key].map((k) => all.get(k)).filter(Boolean) : w.tabs.filter((t) => !claimed.has(t.key)),
        })
      );
      break;
    }
    case "tab.activate":
      editWindow((w) => w.key === e.win, (w) => ({ ...w, active: e.tab }));
      break;
    case "groups.set":
      groups = e.groups;
      break;
  }
  return windows === state.windows && groups === state.groups ? state : { windows, groups };
}

export const applyAll = (state, events) => events.reduce(apply, state);

/** Events that turn `prev` into `next`. */
export function diff(prev, next) {
  const events = [];
  let sim = prev;
  const emit = (e) => {
    events.push(e);
    sim = apply(sim, e);
  };
  const before = new Map(tabsOf(prev).map((t) => [t.key, t]));
  const after = new Set(tabsOf(next).map((t) => t.key));
  const oldWindows = new Set(prev.windows.map((w) => w.key));
  const simWindow = (key) => sim.windows.find((x) => x.key === key);

  for (const w of next.windows) {
    if (!oldWindows.has(w.key)) emit({ type: "window.open", win: w.key, wstate: w.wstate, bounds: w.bounds });
  }
  for (const w of prev.windows) {
    for (const t of w.tabs) {
      if (!after.has(t.key)) emit({ type: "tab.close", win: w.key, tab: t.key, url: t.url, title: t.title });
    }
  }
  for (const w of next.windows) {
    for (const t of w.tabs) {
      const old = before.get(t.key);
      if (!old) {
        emit({ type: "tab.open", win: w.key, tab: t.key, url: t.url, title: t.title, data: t });
        continue;
      }
      let base = old;
      if (old.url !== t.url) {
        emit({ type: "tab.navigate", win: w.key, tab: t.key, url: t.url, title: t.title });
        base = { ...old, url: t.url, title: t.title, scrollY: 0 };
      }
      const patch = {};
      for (const f of ["title", "pinned", "group", "scrollY"]) if (base[f] !== t[f]) patch[f] = t[f];
      if (Object.keys(patch).length) emit({ type: "tab.update", win: w.key, tab: t.key, patch });
    }
  }
  const orders = {};
  for (const w of next.windows) {
    if (!same(keysOf(simWindow(w.key)), keysOf(w))) orders[w.key] = keysOf(w);
  }
  if (Object.keys(orders).length) emit({ type: "tabs.order", orders });
  const kept = new Set(next.windows.map((w) => w.key));
  for (const w of prev.windows) if (!kept.has(w.key)) emit({ type: "window.close", win: w.key });
  for (const w of next.windows) {
    if (simWindow(w.key).active !== w.active) {
      const t = w.tabs.find((x) => x.key === w.active);
      emit({ type: "tab.activate", win: w.key, tab: w.active, url: t?.url, title: t?.title });
    }
    const now = simWindow(w.key);
    if (now.wstate !== w.wstate || !same(now.bounds, w.bounds)) {
      emit({ type: "window.update", win: w.key, wstate: w.wstate, bounds: w.bounds });
    }
  }
  if (!same(prev.groups, next.groups)) emit({ type: "groups.set", groups: next.groups });
  return events;
}

/**
 * Turn live Chrome data into a state, giving each tab, window and group a stable key.
 * Same browser run: match by Chrome id. After a restart ids are meaningless, so match by URL.
 * `restoring` lists tabs Chrome may still be bringing back; `closed` lists tabs closed moments ago.
 */
export function observe({ windows, groups, scrolls = {} }, head, sameRun, excluded, makeKey, { restoring = null, closed = [] } = {}) {
  const ids = sameRun ? head.ids : { tab: {}, win: {}, group: {} };
  const out = { tab: {}, win: {}, group: {} };
  const prevTabs = new Map(tabsOf(head.state).map((t) => [t.key, t]));
  const used = new Set();
  // A key that belongs to a tab which is still there is not up for grabs.
  const live = new Set(windows.flatMap((w) => (w.tabs ?? []).map((t) => String(t.id))));
  const reserved = new Set(Object.entries(ids.tab).filter(([id]) => live.has(id)).map(([, key]) => key));
  const sighted = new Set((sameRun ? head.ids.seen ?? [] : []).map(String));
  const openWindows = new Set(windows.map((w) => ids.win[w.id]).filter(Boolean));
  const spare = (list, url, fits = () => true) =>
    list.find((m) => !used.has(m.tab.key) && !reserved.has(m.tab.key) && normalizeUrl(m.tab.url) === normalizeUrl(url) && fits(m));
  const groupById = new Map(groups.map((g) => [g.id, g]));
  const state = emptyState();

  for (const win of windows) {
    if (win.incognito || (win.type && win.type !== "normal")) continue;
    const tabs = [];
    let active = null;
    let activeHidden = false;
    let winKey = ids.win[win.id];
    for (const tab of [...(win.tabs ?? [])].sort((a, b) => a.index - b.index)) {
      let key = ids.tab[tab.id];
      if (used.has(key)) key = undefined;
      const known = prevTabs.get(key);
      // While loading, keep the previous page so redirect chains count as one visit.
      const loading = tab.status === "loading" && known;
      const url = sanitizeUrl(loading ? known.url : tab.url || tab.pendingUrl);
      if (!isRestorable(url)) continue;
      let match;
      if (!key) {
        if (restoring) {
          match = spare(restoring, url);
          if (match) winKey ??= match.win;
        }
        // Reopened (Ctrl+Shift+T) tabs arrive with their address, back where they were. A blank
        // tab typed into, one opened from a link, or one anywhere else is a new tab.
        if (!match && !sighted.has(String(tab.id)) && tab.openerTabId === undefined) {
          const sameWindow = (m) => (winKey ? m.win === winKey : !openWindows.has(m.win));
          match = spare(closed, url, (m) => m.index === tab.index && !!tab.pinned === m.tab.pinned && sameWindow(m));
          if (match) winKey ??= match.win;
        }
        key = match?.tab.key;
      }
      if (isExcluded(url, excluded)) {
        activeHidden ||= !!tab.active;
        if (!key) continue;
        used.add(key);
        out.tab[tab.id] = key; // so it carries on if the site is removed from the list
        const kept = prevTabs.get(key);
        // Already recorded on a listed site: leave it exactly as it was, so nothing new is written.
        // A tab that has just moved there from another site drops out, as that page has gone.
        if (kept && isExcluded(kept.url, excluded)) {
          tabs.push(kept);
          if (kept.group) {
            state.groups[kept.group] ??= head.state.groups[kept.group];
            if (groupById.has(tab.groupId)) out.group[tab.groupId] ??= kept.group;
          }
        }
        continue;
      }
      key ??= makeKey();
      used.add(key);
      out.tab[tab.id] = key;
      const old = prevTabs.get(key) ?? match?.tab;

      let group = null;
      const g = groupById.get(tab.groupId);
      if (g) {
        out.group[g.id] ??= ids.group[g.id] ?? makeKey();
        group = out.group[g.id];
        state.groups[group] = { title: g.title ?? "", color: g.color ?? "grey", collapsed: !!g.collapsed };
      }
      let scrollY = old && old.url === url ? old.scrollY : 0;
      const seen = scrolls[tab.id];
      // Ignore small scroll movements so they do not flood the history.
      if (Number.isFinite(seen) && Math.abs(seen - scrollY) > 200) scrollY = Math.round(seen);
      const title = loading ? known.title : String(tab.title || old?.title || "").slice(0, 300);
      tabs.push({ key, url, title, pinned: !!tab.pinned, group, scrollY });
      if (tab.active) active = key;
    }
    if (!tabs.length) continue;
    if (!winKey || state.windows.some((w) => w.key === winKey)) winKey = makeKey();
    out.win[win.id] = winKey;
    // Switching to a listed site is not recorded.
    if (activeHidden) active = head.state.windows.find((w) => w.key === winKey)?.active ?? null;
    state.windows.push({
      key: winKey,
      wstate: win.state ?? "normal",
      bounds: Number.isFinite(win.width) ? { left: win.left, top: win.top, width: win.width, height: win.height } : null,
      active,
      tabs,
    });
  }
  return { state, ids: out };
}

/** Shape expected by restoreSnapshot. */
export function toSnapshot(state) {
  return {
    windows: state.windows.map((w, i) => {
      const keys = [...new Set(w.tabs.map((t) => t.group).filter(Boolean))];
      return {
        focused: i === 0,
        state: w.wstate ?? "normal",
        bounds: w.bounds,
        groups: keys.map((k) => state.groups[k] ?? { title: "", color: "grey", collapsed: false }),
        tabs: w.tabs.map((t) => ({ ...t, active: t.key === w.active, group: t.group ? keys.indexOf(t.group) : null })),
      };
    }),
  };
}

/** What differs going from state `a` to state `b`. */
export function compare(a, b) {
  const index = (s) => s.windows.flatMap((w) => w.tabs.map((t) => ({ ...t, win: w.key, u: normalizeUrl(t.url) })));
  const right = index(b);
  const taken = new Set();
  const removed = [];
  const moved = [];
  const groupTitle = (s, g) => (g ? s.groups[g]?.title ?? "" : null);
  for (const t of index(a)) {
    const m =
      right.find((r) => !taken.has(r) && r.key === t.key && r.u === t.u) ??
      right.find((r) => !taken.has(r) && r.u === t.u);
    if (!m) removed.push(t);
    else {
      taken.add(m);
      if ((m.key === t.key && m.win !== t.win) || groupTitle(a, t.group) !== groupTitle(b, m.group)) moved.push(m);
    }
  }
  return { added: right.filter((r) => !taken.has(r)), removed, moved };
}

/** Reject damaged stored data. */
export function isValidState(s) {
  return (
    !!s &&
    Array.isArray(s.windows) &&
    typeof s.groups === "object" &&
    s.windows.every((w) => Array.isArray(w?.tabs) && w.tabs.every((t) => t?.key && typeof t.url === "string"))
  );
}
