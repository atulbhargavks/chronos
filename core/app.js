import { createRecorder } from "./recorder.js";
import { restoreSnapshot } from "./restore.js";
import { tabsOf, toSnapshot, compare, emptyState, visibleState, applyAll } from "./state.js";
import { recap, replay, spans, visibleEvents, eventsFor } from "./story.js";
import { normalizeUrl, isExcluded, siteFrom } from "./url.js";
import { UserError, mask } from "./errors.js";
import { createAiFeatures } from "./aifeatures.js";
import { createBenchmark } from "./benchmark/runner.js";
const UNDO_MS = 10 * 60_000;
const SCROLL = "pendingScroll";

/** Every user action. `chrome`, storage and clock are injected so it can be tested. */
export function createApp(chrome, db, options = {}) {
  const now = options.now ?? Date.now;
  const makeKey = options.makeKey ?? (() => crypto.randomUUID());
  const rec = createRecorder(chrome, db, { now, makeKey });
  const busy = new Set();
  let scrollQueue = Promise.resolve();

  const name = (value) => {
    const clean = String(value ?? "").trim().slice(0, 80);
    if (!clean) throw new UserError("Please enter a name.");
    return clean;
  };
  const workspace = async (id) => {
    const ws = await db.get("workspaces", id);
    if (!ws) throw new UserError("Workspace not found.");
    return ws;
  };
  const put = (store, value) => rec.locked(() => db.commit([{ store, put: value }]));
  const keysOf = (ws) => new Set(ws.tabs.map((t) => t.key));

  /** What may be shown. Stored data is never changed by this. */
  async function view() {
    const { excluded } = await rec.getSettings();
    const hidden = (url) => isExcluded(url, excluded);
    return { hidden, state: (s) => visibleState(s, excluded), tabs: (list) => list.filter((t) => !hidden(t.url)) };
  }
  /** The whole event log and the state it starts from. */
  async function history() {
    const events = await db.range("events", 0);
    // Pruned history starts from the oldest snapshot rather than an empty browser.
    let start = emptyState();
    let since;
    const { list } = await rec.getIndex();
    if (list.length && !(events[0]?.seq <= 1)) {
      start = (await db.get("snapshots", list[0].seq))?.state ?? start;
      since = list[0].t;
    }
    return { events, start, since };
  }

  async function openTabs(keys) {
    const { state } = await rec.getHead();
    return (await view()).tabs(tabsOf(state))
      .filter((t) => !keys || keys.includes(t.key))
      .map(({ key, url, title, pinned, scrollY, group }) => ({
        key, url, title, pinned, scrollY, group: group ? state.groups[group] ?? null : null,
      }));
  }

  function withScroll(fn) {
    const run = scrollQueue.then(async () => {
      const pending = (await chrome.storage.session.get(SCROLL))[SCROLL] ?? {};
      const result = fn(pending);
      await chrome.storage.session.set({ [SCROLL]: pending });
      return result;
    });
    scrollQueue = run.catch(() => {});
    return run;
  }

  async function applyScroll(tabId, url) {
    const target = await withScroll((pending) => {
      const entry = pending[tabId];
      delete pending[tabId];
      return entry;
    });
    // A redirect, such as to a login page, must not be scrolled.
    if (!target || normalizeUrl(target.url) !== normalizeUrl(url)) return false;
    try {
      await chrome.scripting.executeScript({ target: { tabId }, func: (y) => window.scrollTo(0, y), args: [target.y] });
      return true;
    } catch {
      return false;
    }
  }

  async function checkpoint(label) {
    await rec.sync();
    // Recorded data only: while paused, nothing browsed since may be stored.
    const { state, t, branch } = await rec.getHead();
    if (!tabsOf((await view()).state(state)).length) throw new UserError("There are no web tabs to save.");
    const cp = { id: makeKey(), t: Math.max(now(), t), name: label, state, branch };
    await put("checkpoints", cp);
    return cp.id;
  }

  /** Open a saved state in new windows. Nothing already open is closed. */
  async function restore(id, state, { branchFrom } = {}) {
    if (busy.has(id)) throw new UserError("That restore is already running.");
    busy.add(id);
    try {
      if (!tabsOf(state).length) throw new UserError("There was nothing open to restore.");
      await rec.sync(); // record what happened before any new branch starts
      const report = await rec.locked(async () => {
        const head = await rec.getHead();
        const open = new Set(tabsOf(await rec.current()).map((t) => t.key));
        const wanted = new Map(tabsOf(state).map((t) => [t.key, t.url]));
        const result = await restoreSnapshot(chrome, toSnapshot(state));
        // Reopened tabs keep their identity, so their history carries on.
        for (const [tabId, key] of Object.entries(result.keys)) {
          if (open.has(key)) continue;
          head.ids.tab[tabId] = key;
          head.guards = { ...head.guards, [key]: { url: wanted.get(key), t: now() } };
        }
        const ops = [];
        if (branchFrom !== undefined) {
          const branch = { id: makeKey(), parent: head.branch, fromT: branchFrom, startSeq: head.seq + 1, t: now() };
          head.branch = branch.id;
          ops.push({ store: "branches", put: branch });
        }
        await db.commit([...ops, { store: "meta", put: head }]);
        return result;
      });
      await withScroll((pending) => Object.assign(pending, report.scroll));
      for (const tabId of Object.keys(report.scroll)) {
        const tab = await chrome.tabs.get(Number(tabId)).catch(() => null);
        if (tab?.status === "complete") await applyScroll(tab.id, tab.url);
      }
      await rec.sync();
      return { tabs: report.tabs, windows: report.windows, failed: report.failed.map((f) => f.url) };
    } finally {
      busy.delete(id);
    }
  }

  const stateOfTabs = (tabs) => {
    const state = { windows: [{ key: "w", wstate: "normal", bounds: null, active: null, tabs: [] }], groups: {} };
    for (const t of tabs) {
      let group = null;
      if (t.group) {
        group = `${t.group.title}|${t.group.color}`;
        state.groups[group] = t.group;
      }
      state.windows[0].tabs.push({ ...t, group });
    }
    return state;
  };

  /** Resolve "a checkpoint" or "a moment" to a state. */
  async function pick({ checkpointId, at }) {
    if (checkpointId) {
      const cp = await db.get("checkpoints", checkpointId);
      if (!cp) throw new UserError("Checkpoint not found.");
      return { state: (await view()).state(cp.state), t: cp.t };
    }
    if (!Number.isFinite(at)) throw new UserError("Choose a time.");
    return { state: (await view()).state(await rec.stateAt(at)), t: at };
  }

  const features = createAiFeatures({
    ai: options.ai, db, rec, now, view, history, keysOf, workspace,
    clock: options.clock ?? (() => performance.now()), waits: options.aiWaits,
  });

  const bench = createBenchmark({ source: features.benchSource, ai: options.ai, db, clock: options.clock ?? (() => performance.now()), now: options.benchNow ?? (() => Date.now()), pauseMs: options.benchPauseMs, waits: options.aiWaits, keepAlive: () => chrome.runtime?.getPlatformInfo?.(), heartbeatMs: options.benchHeartbeatMs });
  const handlers = {
    ...features.handlers,
    ...bench.handlers,
    async overview() {
      await rec.sync();
      const head = await rec.getHead();
      const v = await view();
      const { events, start, since } = await history();
      const all = await db.getAll("workspaces");
      const workspaces = all
        .filter((w) => !w.deletedAt)
        .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
        .map((w) => ({ id: w.id, name: w.name, lastUsedAt: w.lastUsedAt, tabs: v.tabs(w.tabs) }));
      const member = new Set(workspaces.flatMap((w) => w.tabs.map((t) => t.key)));
      const { list } = await rec.getIndex();
      return {
        workspaces,
        open: (await openTabs()).map((t) => ({ key: t.key, title: t.title || t.url, sorted: member.has(t.key) })),
        deleted: all.filter((w) => w.deletedAt && now() - w.deletedAt < UNDO_MS).map((w) => ({ id: w.id, name: w.name })),
        checkpoints: (await db.getAll("checkpoints"))
          .filter((c) => !c.auto) // automatic ones saved by earlier versions stay stored, unlisted
          .sort((a, b) => b.t - a.t)
          .map((c) => ({ id: c.id, name: c.name, t: c.t, branch: c.branch, count: tabsOf(v.state(c.state)).length })),
        range: { from: list[0]?.t ?? head.t, to: head.t },
        spans: spans(events, Math.max(now(), head.t), v.hidden, start, since),
        until: Math.max(now(), head.t),
        branches: await db.getAll("branches"),
        settings: await rec.getSettings(),
        notice: (await db.get("meta", "notice"))?.text ?? "",
      };
    },

    async createWorkspace(m) {
      const label = name(m.name);
      await rec.sync();
      const tabs = await openTabs(m.keys ?? []);
      if (!tabs.length) throw new UserError("Tick at least one open tab.");
      const ws = { id: makeKey(), name: label, createdAt: now(), lastUsedAt: now(), tabs };
      await put("workspaces", ws);
      return ws.id;
    },
    async addTabs(m) {
      await rec.sync();
      const ws = await workspace(m.id);
      const have = keysOf(ws);
      const extra = (await openTabs(m.keys ?? [])).filter((t) => !have.has(t.key));
      if (!extra.length) throw new UserError("Tick an open tab that is not already in it.");
      await put("workspaces", { ...ws, tabs: [...ws.tabs, ...extra], lastUsedAt: now() });
    },
    async removeTab(m) {
      const ws = await workspace(m.id);
      await put("workspaces", { ...ws, tabs: ws.tabs.filter((t) => t.key !== m.key) });
    },
    async rename(m) {
      await put("workspaces", { ...(await workspace(m.id)), name: name(m.name) });
    },
    async remove(m) {
      await put("workspaces", { ...(await workspace(m.id)), deletedAt: now() });
    },
    async undoRemove(m) {
      const { deletedAt, ...ws } = await workspace(m.id);
      await put("workspaces", ws);
    },
    async restoreWorkspace(m) {
      const ws = await workspace(m.id);
      const result = await restore(ws.id, stateOfTabs((await view()).tabs(ws.tabs)));
      await put("workspaces", { ...(await workspace(m.id)), lastUsedAt: now() });
      return result;
    },

    async recap(m) {
      const ws = await workspace(m.id);
      const { events, start } = await history();
      return recap(visibleEvents(events, (await view()).hidden, start), keysOf(ws));
    },
    async replay(m) {
      const keys = m.id ? keysOf(await workspace(m.id)) : null;
      const { events, start, since } = await history();
      const { hidden } = await view();
      const frames = replay(start, events, keys, hidden);
      if (!frames.length) return { frames, spans: [] };
      // The chart covers the same tabs and the same stretch of time as the steps.
      const mine = { ...start, windows: start.windows.map((w) => ({ ...w, tabs: w.tabs.filter((t) => !keys || keys.has(t.key)) })) };
      const bars = spans(eventsFor(events, keys), frames.at(-1).t, hidden, mine, since);
      return { frames, spans: bars.filter((s) => s.to >= frames[0].t) };
    },

    /** Reopen what one replay step shows. Found by event number, as steps can share a time. */
    async restoreFrame(m) {
      const keys = m.id ? keysOf(await workspace(m.id)) : null;
      const { events, start } = await history();
      const step = events.findIndex((e) => e.seq === m.seq);
      if (step < 0) throw new UserError("That step is no longer in history.");
      const then = (await view()).state(applyAll(start, events.slice(0, step + 1)));
      const state = {
        // A group's name can be recorded just after the step, at the same time.
        groups: { ...applyAll(start, events.filter((e) => e.t <= events[step].t)).groups, ...then.groups },
        windows: then.windows
          .map((w) => ({ ...w, tabs: w.tabs.filter((t) => !keys || keys.has(t.key)) }))
          .filter((w) => w.tabs.length),
      };
      if (!state.windows.length) throw new UserError("No tabs were open at this step, so nothing was opened.");
      const result = await restore(`step:${m.seq}`, state, { branchFrom: events[step].t });
      if (m.id) await put("workspaces", { ...(await workspace(m.id)), lastUsedAt: now() });
      return result;
    },

    async preview(m) {
      const { state } = await pick(m);
      return state.windows.map((w) => w.tabs.map((t) => t.title || t.url));
    },
    async restorePoint(m) {
      const { state, t } = await pick(m);
      return restore(m.checkpointId ?? `at:${t}`, state, { branchFrom: t });
    },
    async compare(m) {
      await rec.sync();
      const then = (await pick(m)).state;
      const d = compare(then, (await view()).state(await rec.current()));
      const titles = (list) => list.map((t) => t.title || t.url);
      return { added: titles(d.added), removed: titles(d.removed), moved: titles(d.moved) };
    },
    /** Reopen only what has gone missing since that point. */
    async rollback(m) {
      await rec.sync();
      const { state, t } = await pick(m);
      const gone = new Set(compare(state, (await view()).state(await rec.current())).removed.map((x) => x.key));
      const missing = {
        groups: state.groups,
        windows: state.windows.map((w) => ({ ...w, tabs: w.tabs.filter((x) => gone.has(x.key)) })).filter((w) => w.tabs.length),
      };
      if (!missing.windows.length) throw new UserError("Nothing is missing: every tab from then is open.");
      return restore(`rollback:${t}`, missing, { branchFrom: t });
    },
    checkpoint: (m) => checkpoint(name(m.name)),
    removeCheckpoint: (m) => rec.locked(() => db.commit([{ store: "checkpoints", del: m.id }])),

    async search(m) {
      const q = String(m.q ?? "").trim().toLowerCase();
      const day = m.day ? new Date(`${m.day}T00:00`).getTime() : null;
      if (!q && day === null) return { workspaces: [], pages: [] };
      const inDay = (t) => day === null || (t >= day && t < day + 24 * 3600_000);
      const has = (t) => `${t.title} ${t.url}`.toLowerCase().includes(q);
      const v = await view();
      const log = await history();
      const events = visibleEvents(log.events, v.hidden, log.start).filter(
        (e) => (e.type === "tab.open" || e.type === "tab.navigate") && inDay(e.t) && has(e)
      );
      const found = new Set(events.map((e) => e.tab));
      const workspaces = (await db.getAll("workspaces"))
        .filter((w) => !w.deletedAt)
        .map((w) => ({ ...w, tabs: v.tabs(w.tabs) }))
        .filter((w) => {
          const named = w.name.toLowerCase().includes(q);
          if (day === null) return named || w.tabs.some(has);
          return w.tabs.some((t) => found.has(t.key)) || (named && inDay(w.lastUsedAt));
        })
        .map((w) => ({ id: w.id, name: w.name }));
      const pages = [...new Map(events.map((e) => [e.url, { title: e.title || e.url, t: e.t }])).values()].reverse().slice(0, 50);
      return { workspaces, pages };
    },

    async settings(m) {
      const s = await rec.getSettings();
      if (typeof m.paused === "boolean") s.paused = m.paused;
      await put("meta", s);
      await rec.sync();
      return s;
    },
    async excludeSite(m) {
      const site = siteFrom(m.site);
      if (!site) throw new UserError("That is not a site. Type one like example.com, or paste a web link.");
      const s = await rec.getSettings();
      const added = !s.excluded.includes(site);
      if (added) await put("meta", { ...s, excluded: [...s.excluded, site] });
      await rec.sync();
      return { site, added };
    },
    async includeSite(m) {
      const s = await rec.getSettings();
      await put("meta", { ...s, excluded: s.excluded.filter((x) => x !== m.site) });
      await rec.sync();
      return m.site;
    },
  };

  async function handle(message) {
    try {
      if (!Object.hasOwn(handlers, message?.type)) throw new UserError("Unknown request.");
      return { ok: true, data: await handlers[message.type](message) };
    } catch (err) {
      if (err instanceof UserError) return { ok: false, error: err.message };
      console.error("CHRONOS:", mask(err?.stack ?? err));
      return { ok: false, error: "Something went wrong. Please try again." };
    }
  }

  return { handle, applyScroll, sync: rec.sync, prune: rec.prune, recorder: rec, ai: { run: features.run }, benchmark: bench };
}
