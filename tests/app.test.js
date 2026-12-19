import { test, equal, ok, rejects } from "./harness.js";
import { fakeChrome } from "./fake-chrome.js";
import { tabsOf, newKey, emptyState } from "./helpers.js";
import { createApp } from "../core/app.js";
import { memoryDb, idbDb, DB_VERSION } from "../core/db.js";

const MIN = 60_000;
function setup(dbOptions, db = memoryDb(dbOptions)) {
  const f = fakeChrome();
  const clock = { t: new Date(2026, 11, 7, 9, 0).getTime() };
  const options = { now: () => clock.t, makeKey: newKey };
  const app = createApp(f.chrome, db, options);
  const tick = async (mins = 1) => {
    clock.t += mins * MIN;
    await app.sync();
    return clock.t;
  };
  const call = async (type, args = {}) => {
    const r = await app.handle({ type, ...args });
    if (!r.ok) throw new Error(r.error);
    return r.data;
  };
  return { f, db, app, clock, tick, call, options };
}
const urlsAt = async (app, t) => tabsOf(await app.recorder.stateAt(t)).map((x) => x.url);
const web = (f) => f.urls().filter((u) => u.startsWith("http")).sort();
const u = (...names) => names.map((n) => `https://${n}.com/`);

test("T02 state at a past time equals what was open then", async () => {
  const { f, app, tick } = setup();
  const [a, b] = f.open(...u("a", "b"));
  const t1 = await tick();
  f.close(b.id);
  f.navigate(a.id, "https://c.com/");
  const t2 = await tick(10);
  equal(await urlsAt(app, t1), u("a", "b"));
  equal(await urlsAt(app, t2), u("c"));
  equal(await urlsAt(app, t2 - MIN), u("a", "b"));
});

test("T03 rebuilding before any data gives an empty state", async () => {
  const { app, clock } = setup();
  equal(await app.recorder.stateAt(clock.t), emptyState());
});

test("T05 a restarted worker neither loses nor duplicates events", async () => {
  const s = setup();
  s.f.open(...u("a", "b"));
  await s.tick();
  const count = s.db.data.events.size;
  const again = createApp(s.f.chrome, s.db, s.options);
  await again.sync();
  equal(s.db.data.events.size, count);
  s.f.addTab(s.f.windows[0], "https://c.com/");
  await again.sync();
  equal(tabsOf((await again.recorder.getHead()).state).length, 3);
});

test("T06 after a browser restart tabs keep their identity", async () => {
  const { f, app, tick, db } = setup();
  f.open(...u("a", "b"));
  await tick();
  const keys = tabsOf((await app.recorder.getHead()).state).map((t) => t.key);
  const before = db.data.events.size;
  f.restart();
  await tick();
  equal(tabsOf((await app.recorder.getHead()).state).map((t) => t.key), keys);
  equal(db.data.events.size, before);
});

test("T07 closing a window of 10 tabs is one action and recoverable", async () => {
  const { f, app, tick, call } = setup();
  f.open(...u(..."abcdefghij"));
  const t1 = await tick();
  f.closeAll();
  await tick();
  equal((await urlsAt(app, t1)).length, 10);
  equal((await call("overview")).checkpoints, []);
});

test("T09 incognito and internal pages are not recorded", async () => {
  const { f, app, tick } = setup();
  f.open("chrome://settings/", "https://ok.com/", "about:blank");
  f.addTab(f.addWindow({ incognito: true }), "https://secret.com/");
  const t = await tick();
  equal(await urlsAt(app, t), u("ok"));
});

test("T10 restoring a past moment opens new windows and leaves current ones", async () => {
  const { f, tick, call } = setup();
  const [a] = f.open(...u("a", "b"));
  const t1 = await tick();
  f.navigate(a.id, "https://z.com/");
  await tick();
  equal(await call("preview", { at: t1 }), [u("a", "b")]);
  equal((await call("restorePoint", { at: t1 })).tabs, 2);
  equal(f.windows.length, 2);
  equal(web(f), u("a", "b", "b", "z"));
});

test("T11 create, rename, delete and undo a workspace", async () => {
  const { f, tick, call } = setup();
  f.open(...u("a"));
  await tick();
  const keys = (await call("overview")).open.map((t) => t.key);
  const id = await call("createWorkspace", { name: " Work ", keys });
  await call("rename", { id, name: "Thesis" });
  equal((await call("overview")).workspaces[0].name, "Thesis");
  await call("remove", { id });
  equal((await call("overview")).workspaces, []);
  await call("undoRemove", { id });
  equal((await call("overview")).workspaces.length, 1);
  await rejects(() => call("createWorkspace", { name: " ", keys }), /name/);
  await rejects(() => call("createWorkspace", { name: "x", keys: [] }), /Tick/);
});

test("T12 primary scenario: only the 5 Claude Code tabs come back", async () => {
  const { f, tick, call } = setup();
  const claude = ["c1", "c2", "c3", "c4", "c5"];
  const tabs = f.open(...u(...claude, "p1", "p2", "p3", "r1", "r2", "r3", "r4", "d1", "d2"));
  await tick();
  const keys = (await call("overview")).open.slice(0, 5).map((t) => t.key);
  const id = await call("createWorkspace", { name: "Claude Code", keys });
  f.navigate(tabs[0].id, "https://c1.com/config"); // the workspace follows the tab
  await tick();
  f.closeAll();
  await tick(2 * 24 * 60);
  equal((await call("restoreWorkspace", { id })).tabs, 5);
  equal(web(f), ["https://c1.com/config", ...u("c2", "c3", "c4", "c5")].sort());
  const lines = (await call("recap", { id })).lines;
  ok(lines.some((l) => l.startsWith("5 pages:")), lines.join(" "));
});

test("T13 a tab in two workspaces restores independently", async () => {
  const { f, tick, call } = setup();
  f.open(...u("a", "b"));
  await tick();
  const [a, b] = (await call("overview")).open.map((t) => t.key);
  const one = await call("createWorkspace", { name: "1", keys: [a, b] });
  const two = await call("createWorkspace", { name: "2", keys: [a] });
  await call("removeTab", { id: two, key: a });
  await call("addTabs", { id: two, keys: [b] });
  f.closeAll();
  equal((await call("restoreWorkspace", { id: one })).tabs, 2);
  equal((await call("restoreWorkspace", { id: two })).tabs, 1);
});

test("T14 failing tab, group and off-screen window give a partial restore", async () => {
  const { f, tick, call } = setup();
  const tabs = f.open(...u("a", "b"));
  const g = await f.chrome.tabs.group({ tabIds: [tabs[1].id] });
  await f.chrome.tabGroups.update(g, { title: "G" });
  const t = await tick();
  f.closeAll();
  await tick();
  Object.assign(f.fail, { bounds: true, group: true });
  f.fail.urls.add("https://a.com/");
  const r = await call("restorePoint", { at: t });
  equal([r.tabs, r.failed], [1, ["https://a.com/", "group:G"]]);
});

test("T15 a double click restores once", async () => {
  const { f, tick, app } = setup();
  f.open(...u("a"));
  const t = await tick();
  const results = await Promise.all([app.handle({ type: "restorePoint", at: t }), app.handle({ type: "restorePoint", at: t })]);
  equal(results.map((r) => r.ok), [true, false]);
  equal(f.windows.length, 2);
});

test("T16 scroll is applied once and never to a redirected page", async () => {
  const { f, tick, call, app } = setup();
  const [a] = f.open(...u("a"));
  await tick();
  a.scrollY = 900;
  const t = await tick();
  f.closeAll();
  await tick();
  // Keep reopened tabs "loading" so their positions stay queued.
  const create = f.chrome.tabs.create;
  const made = [];
  f.chrome.tabs.create = async (p) => {
    const tab = await create(p);
    f.windows.at(-1).tabs.at(-1).status = "loading";
    made.push(tab);
    return tab;
  };
  await call("restorePoint", { at: t });
  equal(await app.applyScroll(made[0].id, "https://login.com/"), false);
  equal(f.scrolled, []);
  f.closeAll();
  await tick();
  await call("restorePoint", { at: t });
  ok(await app.applyScroll(made[1].id, "https://a.com/"));
  equal(await app.applyScroll(made[1].id, "https://a.com/"), false);
  equal(f.scrolled.map((s) => s.y), [900]);
});

test("T21 restoring then working starts a branch; old history is unchanged", async () => {
  const { f, tick, call, app, db } = setup();
  f.open(...u("a"));
  await tick();
  const id = await call("checkpoint", { name: "A" });
  const t = await tick();
  const old = await db.range("events", 0);
  await tick();
  await call("restorePoint", { checkpointId: id });
  const [branch] = await db.getAll("branches");
  equal([branch.parent, (await app.recorder.getHead()).branch], ["main", branch.id]);
  equal(await db.range("events", 0, old.at(-1).seq), old);
  equal(await urlsAt(app, t), u("a"));
});

test("T22 mass close one by one, then roll back", async () => {
  const { f, tick, call } = setup();
  const tabs = f.open(...u(..."abcdefg"));
  const at = await tick();
  for (const tab of tabs.slice(1)) {
    f.close(tab.id);
    await tick(0.1);
  }
  equal((await call("compare", { at })).removed.length, 6);
  equal((await call("rollback", { at })).tabs, 6);
  equal(web(f), u(..."abcdefg"));
  await rejects(() => call("rollback", { at }), /Nothing is missing/);
});

test("no checkpoint is made automatically; old automatic ones are kept but not listed", async () => {
  const { f, tick, call, db } = setup();
  f.open(...u(..."abcdefg"));
  const at = await tick();
  const mine = await call("checkpoint", { name: "Before a restore" });
  const { state } = await db.get("checkpoints", mine);
  await db.commit([{ store: "checkpoints", put: { id: "old", t: at, name: "Before closing several tabs", auto: true, state, branch: "main" } }]);
  f.closeAll();
  await tick();
  await call("restorePoint", { at });
  equal((await call("overview")).checkpoints.map((c) => c.id), [mine]);
  equal((await db.getAll("checkpoints")).length, 2);
});

test("T23 full storage drops old history and keeps checkpoints", async () => {
  const { f, tick, call, db } = setup({ limit: 40 });
  const [a] = f.open(...u("a"));
  await tick();
  await call("checkpoint", { name: "Keep" });
  let last;
  for (let i = 0; i < 60; i++) {
    f.navigate(a.id, `https://p${i}.com/`);
    last = await tick(10);
  }
  ok(db.data.events.size <= 40, `${db.data.events.size}`);
  const o = await call("overview");
  equal(o.checkpoints.map((c) => c.name), ["Keep"]);
  ok(o.notice.includes("full"), o.notice);
  equal((await call("preview", { at: last })).flat(), ["https://p59.com/"]);
});

test("T23 history older than 30 days is pruned but still rebuildable", async () => {
  const { f, tick, app, db } = setup();
  const [a] = f.open(...u("a"));
  await tick();
  f.navigate(a.id, "https://b.com/");
  const t = await tick(10);
  f.navigate(a.id, "https://c.com/");
  await tick(40 * 24 * 60);
  await app.prune();
  equal(db.data.snapshots.size, 2);
  equal(await urlsAt(app, t), u("b"));
});

test("T24 damaged snapshots are skipped; newer data is not opened", async () => {
  const { f, tick, app, db } = setup();
  const [a] = f.open(...u("a"));
  await tick();
  f.navigate(a.id, "https://b.com/");
  const t = await tick(10);
  const last = [...db.data.snapshots.keys()].at(-1);
  db.data.snapshots.set(last, { seq: last, state: "garbage" });
  equal(await urlsAt(app, t), u("b"));

  const name = `chronos-test-${Math.random()}`;
  await new Promise((resolve) => {
    const req = indexedDB.open(name, DB_VERSION + 1);
    req.onsuccess = () => (req.result.close(), resolve());
  });
  await rejects(() => idbDb(name).get("meta", "head"), /newer version/);
  indexedDB.deleteDatabase(name);
});

test("T25 a clock moving backwards keeps event order", async () => {
  const { f, tick, db } = setup();
  const [a] = f.open(...u("a"));
  await tick();
  f.navigate(a.id, "https://b.com/");
  await tick(-120);
  const times = (await db.range("events", 0)).map((e) => e.t);
  equal(times, [...times].sort((x, y) => x - y));
});

test("T27 pause and excluded sites record nothing", async () => {
  const { f, tick, call, db } = setup();
  await call("excludeSite", { site: "https://www.bank.com/login" });
  f.open("https://bank.com/", "https://login.bank.com/", "https://ok.com/");
  await tick();
  equal(tabsOf((await db.get("meta", "head")).state).map((t) => t.url), u("ok"));
  await call("settings", { paused: true });
  const before = db.data.events.size;
  f.open(...u("later"));
  await tick();
  equal(db.data.events.size, before);
});

test("T28 500 tabs and 100,000 events stay fast", async () => {
  const { f, tick, app, db } = setup();
  const tabs = f.open(...Array.from({ length: 500 }, (_, i) => `https://s${i}.com/`));
  await tick();
  f.navigate(tabs[250].id, "https://changed.com/");
  let start = performance.now();
  await app.sync();
  const syncMs = performance.now() - start;
  const head = await app.recorder.getHead();
  for (let i = 1; i <= 100_000; i++) {
    db.data.events.set(head.seq + i, { seq: head.seq + i, t: head.t, type: "tab.update", tab: "gone", patch: {} });
  }
  start = performance.now();
  equal((await urlsAt(app, head.t)).length, 500);
  const rebuildMs = performance.now() - start;
  ok(syncMs < 200 && rebuildMs < 3000, `sync ${syncMs.toFixed(0)} ms, rebuild ${rebuildMs.toFixed(0)} ms`);
});

test("search by text and day; replay one workspace", async () => {
  const { f, tick, call } = setup();
  f.open("https://claude.com/code", "https://shop.com/");
  await tick();
  const [a] = (await call("overview")).open;
  const id = await call("createWorkspace", { name: "Claude", keys: [a.key] });
  const r = await call("search", { q: "claude", day: "2026-12-07" });
  equal([r.workspaces.map((w) => w.id), r.pages.length], [[id], 1]);
  equal((await call("search", { q: "claude", day: "2026-12-09" })).pages, []);
  equal((await call("replay", { id })).frames.at(-1).tabs.length, 1);
});

test("bad requests return errors instead of throwing", async () => {
  const { app } = setup();
  const bad = [null, { type: "toString" }, { type: "restoreWorkspace", id: "x" }, { type: "restorePoint" }, { type: "checkpoint", name: "n" }];
  for (const m of bad) {
    const r = await app.handle(m);
    ok(!r.ok && r.error, JSON.stringify(m));
  }
});

test("real IndexedDB: record, rebuild and reload", async () => {
  const name = `chronos-test-${Math.random()}`;
  const s = setup({}, idbDb(name));
  s.f.open(...u("a", "b"));
  const t = await s.tick();
  equal(await urlsAt(createApp(s.f.chrome, idbDb(name), s.options), t), u("a", "b"));
  indexedDB.deleteDatabase(name);
});

test("excluded sites: add takes one site or link, rejects junk, and any entry can be removed", async () => {
  const { call, db } = setup();
  equal(await call("excludeSite", { site: " https://www.Bank.com/a,b.com?x=1,2 " }), { site: "bank.com", added: true });
  equal(await call("excludeSite", { site: "bank.com" }), { site: "bank.com", added: false });
  await call("excludeSite", { site: "localhost:3000" });
  for (const bad of ["", "bank", "my bank.com", "a.com,b.com", "ftp://a.com", "mailto:me@a.com", "javascript:alert(1)", "chrome://settings"]) {
    await rejects(() => call("excludeSite", { site: bad }), /not a site/);
  }
  equal((await call("overview")).settings.excluded, ["bank.com", "localhost"]);
  const s = (await db.get("meta", "settings"));
  await db.commit([{ store: "meta", put: { ...s, excluded: [...s.excluded, "a.com,b"] } }]);
  await call("includeSite", { site: "a.com,b" });
  equal(await call("includeSite", { site: "localhost" }), "localhost");
  equal((await call("overview")).settings.excluded, ["bank.com"]);
});

async function bankSetup() {
  const s = setup();
  const tabs = s.f.open("https://ok.com/", "https://bank.com/", "https://login.bank.com/");
  const t = await s.tick();
  const keys = (await s.call("overview")).open.map((x) => x.key);
  const id = await s.call("createWorkspace", { name: "W", keys });
  const cp = await s.call("checkpoint", { name: "C" });
  return { ...s, tabs, t, keys, id, cp };
}
/** Everything the panel can show or open. */
async function everything({ call, t, id, cp }) {
  const o = await call("overview");
  return JSON.stringify([
    o.open, o.spans, o.workspaces, o.checkpoints,
    await call("preview", { at: t }), await call("preview", { checkpointId: cp }),
    await call("compare", { checkpointId: cp }), await call("replay"), await call("replay", { id }),
    await call("recap", { id }), await call("search", { q: "bank" }), await call("search", { q: "bank", day: "2026-12-07" }),
  ]);
}

for (const paused of [false, true]) {
  test(`excluded sites are hidden everywhere and come back${paused ? " (while paused)" : ""}`, async () => {
    const s = await bankSetup();
    const { call, db, f, id, cp } = s;
    if (paused) await call("settings", { paused: true });
    const saved = async () => [(await db.get("workspaces", id)).tabs, (await db.get("checkpoints", cp)).state];
    const before = await saved();
    s.clock.t += MIN; // so excluding does not share the instant of s.t
    await call("excludeSite", { site: "bank.com" });
    const seen = await everything(s);
    ok(!seen.includes("bank.com"), seen);
    equal((await call("search", { q: "bank" })).workspaces, []);
    const o = await call("overview");
    equal([o.open.length, o.workspaces[0].tabs.length, o.checkpoints.map((c) => c.count)], [1, 1, [1]]);
    await call("addTabs", { id, keys: s.keys }).catch(() => {});
    f.navigate(s.tabs[0].id, "https://ok.com/next");
    await s.tick();
    equal((await db.get("workspaces", id)).tabs.slice(1), before[0].slice(1));
    f.closeAll();
    await s.tick();
    for (const [type, args] of [["restoreWorkspace", { id }], ["restorePoint", { checkpointId: cp }], ["restorePoint", { at: s.t }], ["rollback", { checkpointId: cp }]]) {
      f.closeAll();
      await s.tick();
      equal((await call(type, args)).tabs, 1, type);
      ok(!f.urls().some((x) => x.includes("bank")), type);
    }
    await call("includeSite", { site: "bank.com" });
    equal((await saved())[1], before[1]);
    equal((await call("overview")).workspaces[0].tabs.length, 3);
    equal((await call("preview", { at: s.t })).flat().length, 3);
    equal((await call("search", { q: "bank" })).pages.length, 2);
    equal((await call("restoreWorkspace", { id })).tabs, 3);
  });
}

test("excluding keeps open tabs' identity and saved spaces", async () => {
  const { f, tick, call, db } = setup();
  f.open(...Array.from({ length: 6 }, (_, i) => `https://s${i}.bank.com/`), "https://ok.com/");
  await tick();
  const keys = (await call("overview")).open.map((t) => t.key);
  const id = await call("createWorkspace", { name: "W", keys });
  const before = (await db.get("workspaces", id)).tabs;
  await call("excludeSite", { site: "bank.com" });
  await tick();
  await call("includeSite", { site: "bank.com" });
  equal((await call("overview")).open.map((t) => t.key), keys);
  equal((await db.get("workspaces", id)).tabs, before);
});

test("a saved tab on an excluded site is not overwritten when the tab moves on", async () => {
  const { f, tick, call, db } = setup();
  const [a] = f.open("https://bank.com/");
  await tick();
  const id = await call("createWorkspace", { name: "W", keys: (await call("overview")).open.map((t) => t.key) });
  await call("excludeSite", { site: "bank.com" });
  f.navigate(a.id, "https://ok.com/");
  await tick();
  equal((await db.get("workspaces", id)).tabs.map((t) => t.url), u("bank"));
});

test("adding then removing a site leaves history unchanged", async () => {
  const { f, tick, call, db } = setup();
  const [ok1, bank] = f.open("https://ok.com/", "https://bank.com/", "https://bank.com/b");
  f.activate(bank.id);
  await tick();
  const id = await call("createWorkspace", { name: "W", keys: (await call("overview")).open.map((t) => t.key) });
  await tick();
  const seen = async () => {
    const o = await call("overview");
    return [o.spans.map((x) => [x.title, x.from]), await call("recap", { id }), await call("search", { q: "bank" }), await db.range("events", 0)];
  };
  const before = await seen();
  await call("excludeSite", { site: "bank.com" });
  f.navigate(bank.id, "https://bank.com/private");
  await tick();
  f.activate(ok1.id);
  f.activate(bank.id);
  await tick();
  equal(await db.range("events", 0), before.at(-1));
  f.navigate(bank.id, "https://bank.com/");
  await call("includeSite", { site: "bank.com" });
  equal(await seen(), before);
});

test("closing or leaving a listed page while excluded does not leave it shown as open", async () => {
  const { f, tick, call, db } = setup();
  const [, shut, moved] = f.open("https://ok.com/", "https://bank.com/shut", "https://bank.com/moved");
  await tick();
  await call("excludeSite", { site: "bank.com" });
  f.close(shut.id);
  f.navigate(moved.id, "https://next.com/");
  const t = await tick();
  ok(!JSON.stringify((await call("overview")).spans).includes("bank"));
  await call("includeSite", { site: "bank.com" });
  equal((await call("preview", { at: t })).flat(), u("ok", "next"));
  equal((await call("overview")).open.length, 2);
  ok(!JSON.stringify(await db.range("events", 0)).includes("private"));
});

test("bars use the latest title and survive a restore", async () => {
  const { f, tick, call } = setup();
  const [a] = f.open(...u("a"));
  const t = await tick();
  a.title = "Real title";
  await tick();
  equal((await call("overview")).spans[0].title, "Real title");
  await call("restorePoint", { at: t });
  await tick();
  f.open(...u("b"));
  await tick();
  equal((await call("overview")).spans.length, 3);
});

async function spaceOf(s, ...urls) {
  const tabs = s.f.open(...urls);
  await s.tick();
  const keys = (await s.call("overview")).open.map((t) => t.key);
  const id = await s.call("createWorkspace", { name: "W", keys });
  const saved = async () => (await s.db.get("workspaces", id)).tabs;
  return { tabs, keys, id, saved };
}
const headKeys = async (s) => tabsOf((await s.app.recorder.getHead()).state).map((t) => t.key);

test("a partial first sync after a restart does not detach saved spaces", async () => {
  const s = setup();
  const { keys, saved } = await spaceOf(s, ...u("a", "b", "c"));
  s.f.restart();
  const [w] = s.f.windows;
  const late = w.tabs.splice(1);
  w.tabs[0].status = "loading";
  await s.tick(0.1);
  w.tabs.push(late[0]);
  await s.tick(1); // slower than the minimum wait, but something was still loading
  w.tabs[0].status = "complete";
  w.tabs.push(late[1]);
  await s.tick(0.1);
  equal(await headKeys(s), keys);
  s.f.navigate(late[1].id, "https://d.com/");
  await s.tick();
  equal((await saved())[2].url, "https://d.com/");
});

test("a reopened closed tab keeps its identity; unrelated new tabs do not", async () => {
  const s = setup();
  const { tabs, keys, saved } = await spaceOf(s, ...u("a", "b"));
  const w = s.f.windows[0];
  s.f.close(tabs[1].id);
  await s.tick(0.1);
  const typed = s.f.addTab(w, "chrome://newtab/");
  const linked = s.f.addTab(w, "https://b.com/", { openerTabId: tabs[0].id });
  await s.tick(0.1);
  s.f.navigate(typed.id, "https://b.com/");
  await s.tick(0.1);
  ok(!(await headKeys(s)).includes(keys[1]));
  const back = s.f.addTab(w, "https://b.com/", {}, 1); // where it was
  await s.tick(0.1);
  ok((await headKeys(s)).includes(keys[1]));
  s.f.navigate(back.id, "https://c.com/");
  await s.tick();
  equal((await saved())[1].url, "https://c.com/");
});

test("a sign-in redirect after restore does not overwrite the saved address", async () => {
  const s = setup();
  const { id, saved } = await spaceOf(s, "https://app.com/report");
  s.f.closeAll();
  await s.tick();
  await s.call("restoreWorkspace", { id });
  const tab = s.f.windows[0].tabs[0];
  for (const url of ["https://id.com/start?next=report", "https://id.com/login/password"]) {
    s.f.navigate(tab.id, url);
    await s.tick(0.1);
    equal((await saved())[0].url, "https://app.com/report", url);
  }
  s.f.navigate(tab.id, "https://app.com/report");
  await s.tick();
  s.f.navigate(tab.id, "https://app.com/next");
  await s.tick();
  equal((await saved())[0].url, "https://app.com/next");
});

test("while paused, compare and reopen missing use what is open now", async () => {
  const s = setup();
  const { tabs } = await spaceOf(s, ...u("a", "b"));
  const cp = await s.call("checkpoint", { name: "C" });
  await s.call("settings", { paused: true });
  s.f.close(tabs[1].id);
  s.f.addTab(s.f.windows[0], "https://new.com/");
  const events = s.db.data.events.size;
  const d = await s.call("compare", { checkpointId: cp });
  equal([d.added, d.removed], [u("new"), u("b")]);
  equal((await s.call("rollback", { checkpointId: cp })).tabs, 1);
  equal((await s.db.getAll("checkpoints")).length, 1);
  equal(s.db.data.events.size, events);
});

test("nothing browsed while paused is stored, even by a restore", async () => {
  const s = setup();
  const { tabs, id } = await spaceOf(s, ...u("a", "b"));
  const t = await s.tick();
  await s.call("settings", { paused: true });
  s.f.navigate(tabs[1].id, "https://secret.com/");
  s.f.addTab(s.f.windows[0], "https://secret.com/two");
  await s.call("restorePoint", { at: t });
  await s.call("restoreWorkspace", { id });
  const stores = Object.values(s.db.data).map((m) => [...m.values()]);
  ok(!JSON.stringify(stores).includes("secret"));
});

test("the same address opened elsewhere or later is not taken for a reopened tab", async () => {
  for (const [wait, at] of [[0.1, 2], [5, 1]]) {
    const s = setup();
    const { tabs, keys, saved } = await spaceOf(s, ...u("a", "b", "c"));
    s.f.close(tabs[1].id);
    await s.tick(0.1);
    const other = s.f.addTab(s.f.windows[0], "https://b.com/", {}, at);
    await s.tick(wait);
    ok(!(await headKeys(s)).includes(keys[1]), `${wait} ${at}`);
    s.f.navigate(other.id, "https://z.com/");
    await s.tick();
    equal((await saved())[1].url, "https://b.com/");
  }
});

test("multi-step sign-in, also through an excluded site, keeps the saved address", async () => {
  const s = setup();
  const { id, saved } = await spaceOf(s, "https://app.com/report");
  await s.call("excludeSite", { site: "idp.com" });
  s.f.closeAll();
  await s.tick();
  await s.call("restoreWorkspace", { id });
  const tab = s.f.windows[0].tabs[0];
  for (const url of ["https://app.com/login", "https://app.com/two-factor", "https://idp.com/x", "https://sso.net/step2", "https://sso.net/next"]) {
    s.f.navigate(tab.id, url);
    await s.tick(0.1);
    equal((await saved())[0].url, "https://app.com/report", url);
  }
  s.f.navigate(tab.id, "https://app.com/report");
  await s.tick();
  s.f.navigate(tab.id, "https://app.com/after");
  await s.tick();
  equal((await saved())[0].url, "https://app.com/after");
});

test("incognito tab ids are not kept and do not prolong restart matching", async () => {
  const s = setup();
  s.f.open(...u("a"));
  const secret = s.f.addTab(s.f.addWindow({ incognito: true }), "https://secret.com/", { status: "loading" });
  await s.tick();
  s.f.restart();
  await s.tick();
  const head = await s.app.recorder.getHead();
  ok(!head.ids.seen.includes(secret.id) && !(secret.id in head.ids.at));
  ok(!head.restoring?.loading);
});

test("timeline bars cover every tab, including long-open ones and after pruning", async () => {
  const { f, tick, call, app } = setup();
  const tabs = f.open(...u(..."abcdefghij"));
  await tick();
  f.close(tabs[1].id);
  const closedAt = await tick();
  f.navigate(tabs[2].id, "https://z.com/");
  await tick(40 * 24 * 60);
  const before = (await call("overview")).spans;
  equal([before.length, before.filter((x) => x.to === closedAt).length], [10, 1]);
  await tick(10);
  f.navigate(tabs[3].id, "https://y.com/");
  await tick(35 * 24 * 60);
  await app.prune();
  const o = await call("overview");
  equal(o.spans.filter((x) => x.to === o.until).length, 9);
});

test("the replay chart shows only the replayed tabs, over the replayed time", async () => {
  const { f, tick, call } = setup();
  const [, mine] = f.open(...u(..."abcdefghijk"));
  const first = await tick();
  const key = (await call("overview")).open[1].key;
  const id = await call("createWorkspace", { name: "W", keys: [key] });
  await tick();
  f.close(mine.id);
  const last = await tick();
  f.open(...u("later"));
  await tick();
  const one = await call("replay", { id });
  equal(one.spans.map((x) => [x.title, x.from, x.to]), [["https://b.com/", first, last]]);
  equal([one.frames[0].t, one.frames.at(-1).t], [first, last]);
  equal((await call("replay")).spans.length, 12);
  await call("excludeSite", { site: "b.com" });
  equal(await call("replay", { id }), { frames: [], spans: [] });
  ok(!JSON.stringify(await call("replay")).includes("b.com/"));
});

test("restore from a replay step opens only what that step shows", async () => {
  const { f, tick, call, db } = setup();
  const [a, b] = f.open(...u("a", "b", "other"));
  await tick();
  const keys = (await call("overview")).open.slice(0, 2).map((t) => t.key);
  const id = await call("createWorkspace", { name: "W", keys });
  f.close(a.id);
  f.close(b.id);
  await tick(); // two steps sharing one time
  const { frames } = await call("replay", { id });
  const [afterOne, afterBoth] = frames.slice(-2);
  equal([afterOne.t === afterBoth.t, afterOne.tabs.length, afterBoth.tabs.length], [true, 1, 0]);
  const windows = f.windows.length;
  await rejects(() => call("restoreFrame", { id, seq: afterBoth.seq }), /No tabs were open/);
  equal(f.windows.length, windows);
  equal((await call("restoreFrame", { id, seq: afterOne.seq })).tabs, 1);
  equal(web(f), u("b", "other"));
  await tick(); // the restored page has settled
  const live = f.windows.at(-1).tabs.at(-1);
  f.navigate(live.id, "https://next.com/");
  await tick();
  equal((await db.get("workspaces", id)).tabs.map((t) => t.url), u("a", "next"));
  const all = (await call("replay")).frames.find((x) => x.tabs.length === 3);
  await call("excludeSite", { site: "other.com" });
  equal((await call("restoreFrame", { seq: all.seq })).tabs, 2);
});

test("an unexpected failure shows a plain message, while intended messages stay", async () => {
  const { f, app } = setup();
  const log = console.error;
  const logged = [];
  console.error = (...a) => logged.push(a);
  try {
    f.chrome.windows.getAll = async () => {
      throw new TypeError("Cannot set properties of null (setting 'textContent')");
    };
    equal(await app.handle({ type: "overview" }), { ok: false, error: "Something went wrong. Please try again." });
    equal(logged.length, 1);
    equal(await app.handle({ type: "createWorkspace", name: " " }), { ok: false, error: "Please enter a name." });
  } finally {
    console.error = log;
  }
});
