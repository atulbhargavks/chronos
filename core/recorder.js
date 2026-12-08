import { observe, diff, apply, emptyState, isValidState, tabsOf } from "./state.js";
import { isExcluded } from "./url.js";

const SNAPSHOT_EVERY_EVENTS = 100;
const SNAPSHOT_EVERY_MS = 5 * 60_000;
const MASS_CLOSE = 5;
export const RETENTION_MS = 30 * 24 * 3600_000;

export const newHead = () => ({
  id: "head", seq: 0, t: 0, branch: "main", run: null, snapSeq: null, snapT: 0, burst: null,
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

  async function syncNow() {
    const settings = await getSettings();
    if (settings.paused) return [];
    const head = await getHead();
    const run = await runId();
    const windows = await chrome.windows.getAll({ populate: true });
    const groups = await chrome.tabGroups.query({});
    const { state, ids } = observe(
      { windows, groups, scrolls: await readScrolls(windows) },
      head, head.run === run, settings.excluded, makeKey
    );
    const changes = diff(head.state, state);
    const t = Math.max(now(), head.t); // order survives the clock being changed
    const events = changes.map((e, i) => ({ ...e, seq: head.seq + i + 1, t, branch: head.branch }));
    const next = { ...head, run, ids, state, seq: head.seq + events.length, t: events.length ? t : head.t };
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
      // Several tabs closed within a minute: keep the state from before the first.
      // A tab that only became excluded is still open, so it was not closed.
      const present = new Set(Object.values(ids.tab));
      const closed = events.filter((e) => e.type === "tab.close" && !present.has(e.tab) && !isExcluded(e.url, settings.excluded)).length;
      if (closed) {
        const burst = head.burst && t - head.burst.t < 60_000 ? { ...head.burst } : { t, n: 0, state: head.state, saved: false };
        burst.n += closed;
        if (burst.n >= MASS_CLOSE && !burst.saved) {
          ops.push({ store: "checkpoints", put: { id: makeKey(), t: burst.t, name: "Before closing several tabs", auto: true, state: burst.state, branch: head.branch } });
          burst.saved = true;
        }
        next.burst = burst;
      }
      ops.push(...(await workspaceUpdates(events, state, t, settings.excluded)));
    }
    ops.push({ store: "meta", put: next });
    await commitWithRoom(ops, t);
    return events;
  }

  async function workspaceUpdates(events, state, t, excluded) {
    const kinds = ["tab.navigate", "tab.update", "tab.activate", "tab.open"];
    const touched = new Set(events.filter((e) => kinds.includes(e.type)).map((e) => e.tab));
    const live = new Map(tabsOf(state).map((x) => [x.key, x]));
    const ops = [];
    for (const ws of await db.getAll("workspaces")) {
      let used = false;
      const tabs = ws.tabs.map((tab) => {
        // A hidden entry is left as saved, so it comes back unchanged.
        if (!touched.has(tab.key) || !live.has(tab.key) || isExcluded(tab.url, excluded)) return tab;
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
    locked, getHead, getSettings, getIndex, stateAt,
    sync: () => locked(syncNow),
    prune: () => locked(() => pruneBefore(now() - RETENTION_MS)),
  };
}
