import { observe, diff, apply, emptyState, isValidState, tabsOf } from "./state.js";
import { isExcluded, normalizeUrl, parseUrl, domainOf } from "./url.js";

const SNAPSHOT_EVERY_EVENTS = 100;
const SNAPSHOT_EVERY_MS = 5 * 60_000;
// How long after a restart tabs are still matched by address: at least this, longer while loading.
const RESTART_MS = 30_000;
const RESTART_MAX_MS = 5 * 60_000;
const CLOSED_MS = 60_000; // a reopen is only trusted soon after the close
const CLOSED_MAX = 100;
const LOGIN = /(^|[/._-])(log-?in|sign-?in|sso|saml|oauth2?|auth|authorize|accounts|two-?factor|2fa|mfa|otp|verify|verification|challenge|consent|password|callback)([/._-]|$)/i;
const looksLikeLogin = (url) => {
  const u = parseUrl(url);
  return !!u && LOGIN.test(u.hostname + u.pathname);
};
export const RETENTION_MS = 30 * 24 * 3600_000;

export const newHead = () => ({
  id: "head", seq: 0, t: 0, branch: "main", run: null, snapSeq: null, snapT: 0,
  state: emptyState(), ids: { tab: {}, win: {}, group: {} },
});

/** Writes browser changes to the event log and answers questions about the past. */
export function createRecorder(chrome, db, { now = Date.now, makeKey = () => crypto.randomUUID() } = {}) {
  let queue = Promise.resolve();
  /** Everything that writes goes through here, one at a time. */
  const locked = (fn) => {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
  };

  const getHead = async () => (await db.get("meta", "head")) ?? newHead();
  const getSettings = async () => ({ id: "settings", paused: false, excluded: [], ...(await db.get("meta", "settings")) });
  const getIndex = async () => (await db.get("meta", "snapIndex")) ?? { id: "snapIndex", list: [] };

  async function runId() {
    let { run } = await chrome.storage.session.get("run");
    if (!run) await chrome.storage.session.set({ run: (run = makeKey()) });
    return run;
  }

  async function readScrolls(windows) {
    const scrolls = {};
    const active = windows.filter((w) => !w.incognito).flatMap((w) => (w.tabs ?? []).filter((t) => t.active));
    await Promise.all(
      active.map(async (tab) => {
        if (tab.discarded || tab.status === "loading" || !/^https?:/.test(tab.url ?? "")) return;
        try {
          // Only works if the optional site permission was granted.
          const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => window.scrollY });
          scrolls[tab.id] = r?.result;
        } catch {}
      })
    );
    return scrolls;
  }

  /** Look at the browser. Nothing is written. */
  async function look(settings, head) {
    const run = await runId();
    const sameRun = head.run === run;
    // Incognito (and popup) windows are dropped here, so nothing about them is ever kept.
    const windows = (await chrome.windows.getAll({ populate: true })).filter((w) => !w.incognito && (!w.type || w.type === "normal"));
    const groups = await chrome.tabGroups.query({});
    const time = now();
    const previous = head.state.windows.flatMap((w) => w.tabs.map((tab) => ({ tab, win: w.key })));
    let restoring = sameRun ? head.restoring : previous.length ? { since: time, tabs: previous } : null;
    if (restoring) {
      const age = time - restoring.since;
      if (age >= (restoring.loading ? RESTART_MAX_MS : RESTART_MS)) restoring = null;
    }
    const closed = (head.closed ?? []).filter((c) => time - c.t < CLOSED_MS);
    const { state, ids } = observe(
      { windows, groups, scrolls: await readScrolls(windows) },
      head, sameRun, settings.excluded, makeKey, { restoring: restoring?.tabs, closed }
    );
    return { run, sameRun, windows, previous, restoring, closed, state, ids, time };
  }

  /** What is open now, even while paused. */
  async function current() {
    const settings = await getSettings();
    const head = await getHead();
    return settings.paused ? (await look(settings, head)).state : head.state;
  }

  /**
   * A restored page that redirects (usually to sign in) must not replace what a space saved.
   * Returns the keys to leave alone, and which guards to keep.
   */
  function redirects(guards, state, ids, windows, time) {
    const status = new Map(windows.flatMap((w) => (w.tabs ?? []).map((t) => [ids.tab[t.id], t.status])));
    const live = new Map(tabsOf(state).map((t) => [t.key, t]));
    const held = new Set();
    const keep = {};
    for (const [key, guard] of Object.entries(guards ?? {})) {
      const tab = live.get(key);
      if (!tab) {
        // Still open but passing through an excluded site: keep guarding, record nothing.
        if (status.has(key)) {
          held.add(key);
          keep[key] = { ...guard, signin: true };
        }
        continue;
      }
      const url = normalizeUrl(tab.url);
      if (url === normalizeUrl(guard.url)) {
        if (status.get(key) !== "complete" || time - guard.t < RESTART_MS) keep[key] = guard;
        continue;
      }
      const landed = guard.landed ?? (status.get(key) === "complete" ? url : null);
      const away = domainOf(tab.url) !== domainOf(guard.url);
      const step = looksLikeLogin(tab.url);
      const signin = guard.signin || step || away;
      // Moved on from where the redirect ended, and not another sign-in step: follow again.
      // During a sign-in, only once back on the site that was asked for.
      if (guard.landed && url !== guard.landed && !step && !(signin && away)) continue;
      held.add(key);
      keep[key] = { ...guard, landed, signin };
    }
    return { held, keep };
  }

  async function syncNow() {
    const settings = await getSettings();
    if (settings.paused) return [];
    const head = await getHead();
    const { run, sameRun, windows, previous, restoring, closed, state, ids, time } = await look(settings, head);
    const changes = diff(head.state, state);
    const t = Math.max(time, head.t); // order survives the clock being changed
    const events = changes.map((e, i) => ({ ...e, seq: head.seq + i + 1, t, branch: head.branch }));
    const open = windows.flatMap((w) => w.tabs ?? []);
    ids.seen = open.map((x) => x.id);
    ids.at = Object.fromEntries(open.map((x) => [x.id, x.index]));
    const used = new Set(Object.values(ids.tab));
    // Tabs that have really gone, so they can be recognised if reopened.
    const stillThere = new Set(open.map((x) => String(x.id)));
    const moved = new Set(sameRun ? Object.entries(head.ids.tab).filter(([id]) => stillThere.has(id)).map(([, key]) => key) : []);
    const wasAt = new Map(sameRun ? Object.entries(head.ids.tab).map(([id, key]) => [key, head.ids.at?.[id]]) : []);
    const gone = previous
      .filter((p) => !used.has(p.tab.key) && !moved.has(p.tab.key))
      .map((p) => ({ ...p, t: time, index: wasAt.get(p.tab.key) }));
    const goneKeys = new Set(gone.map((g) => g.tab.key));
    const { held, keep } = redirects(head.guards, state, ids, windows, time);
    const next = {
      ...head, run, ids, state, seq: head.seq + events.length, t: events.length ? t : head.t,
      guards: keep,
      closed: [...gone, ...closed.filter((c) => !used.has(c.tab.key) && !goneKeys.has(c.tab.key))].slice(0, CLOSED_MAX),
      restoring: restoring && {
        since: restoring.since,
        loading: open.some((x) => x.status === "loading"),
        tabs: restoring.tabs.filter((m) => !used.has(m.tab.key)),
      },
    };
    const ops = events.map((e) => ({ store: "events", put: e }));

    if (events.length) {
      const due = head.snapSeq === null || next.seq - head.snapSeq >= SNAPSHOT_EVERY_EVENTS || t - head.snapT >= SNAPSHOT_EVERY_MS;
      if (due) {
        const index = await getIndex();
        index.list.push({ seq: next.seq, t });
        ops.push({ store: "snapshots", put: { seq: next.seq, t, state } }, { store: "meta", put: index });
        next.snapSeq = next.seq;
        next.snapT = t;
      }
      ops.push(...(await workspaceUpdates(events, state, t, settings.excluded, held)));
    }
    ops.push({ store: "meta", put: next });
    await commitWithRoom(ops, t);
    return events;
  }

  async function workspaceUpdates(events, state, t, excluded, held) {
    const kinds = ["tab.navigate", "tab.update", "tab.activate", "tab.open"];
    const touched = new Set(events.filter((e) => kinds.includes(e.type)).map((e) => e.tab));
    const live = new Map(tabsOf(state).map((x) => [x.key, x]));
    const ops = [];
    for (const ws of await db.getAll("workspaces")) {
      let used = false;
      const tabs = ws.tabs.map((tab) => {
        // A hidden entry is left as saved, so it comes back unchanged.
        if (!touched.has(tab.key) || !live.has(tab.key) || held.has(tab.key) || isExcluded(tab.url, excluded)) return tab;
        used = true;
        const { url, title, pinned, scrollY, group } = live.get(tab.key);
        return { key: tab.key, url, title, pinned, scrollY, group: group ? state.groups[group] ?? null : null };
      });
      if (used) ops.push({ store: "workspaces", put: { ...ws, tabs, lastUsedAt: t } });
    }
    return ops;
  }

  async function commitWithRoom(ops, t) {
    try {
      await db.commit(ops);
    } catch (err) {
      if (err?.name !== "QuotaExceededError") throw err;
      // Storage full: drop the oldest half of automatic history, keep checkpoints.
      const { list } = await getIndex();
      if (list.length < 2) throw err;
      const index = await pruneBefore(list[Math.floor(list.length / 2)].t);
      const added = ops.find((o) => o.put?.id === "snapIndex")?.put.list.at(-1);
      const rest = ops.map((o) =>
        o.put?.id === "snapIndex" ? { ...o, put: { ...index, list: [...index.list, added] } } : o
      );
      rest.push({ store: "meta", put: { id: "notice", text: "Storage was full, so the oldest history was removed.", t } });
      await db.commit(rest);
    }
  }

  /** Remove history older than `cutoff`, keeping one snapshot to rebuild from. */
  async function pruneBefore(cutoff) {
    const index = await getIndex();
    let keep = 0;
    while (keep + 1 < index.list.length && index.list[keep + 1].t <= cutoff) keep++;
    if (keep === 0) return index;
    const from = index.list[keep].seq;
    index.list = index.list.slice(keep);
    await db.commit([
      { store: "events", delRange: [0, from] },
      { store: "snapshots", delRange: [0, from - 1] },
      { store: "meta", put: index },
    ]);
    return index;
  }

  /** The state of the browser at time `at`. */
  async function stateAt(at) {
    const { list } = await getIndex();
    let i = list.length - 1;
    while (i >= 0 && list[i].t > at) i--;
    // Skip damaged snapshots: an earlier one plus its events gives the same result.
    let snap;
    for (; i >= 0; i--) {
      snap = await db.get("snapshots", list[i].seq);
      if (isValidState(snap?.state)) break;
    }
    let state = i < 0 ? emptyState() : snap.state;
    for (const e of await db.range("events", i < 0 ? 0 : list[i].seq + 1)) {
      if (e.t > at) break;
      state = apply(state, e);
    }
    return state;
  }

  return {
    locked, getHead, getSettings, getIndex, stateAt, current,
    sync: () => locked(syncNow),
    prune: () => locked(() => pruneBefore(now() - RETENTION_MS)),
  };
}
