import { test, equal, ok } from "./harness.js";
import { apply, applyAll, diff, compare, emptyState, observe, newKey } from "./helpers.js";
import { sanitizeUrl, isRestorable } from "../core/url.js";
import { recap, replay } from "../core/story.js";

const tab = (key, url = `https://${key}.com`) => ({ key, url, title: key, pinned: false, group: null, scrollY: 0 });
const win = (key, tabs, active = tabs[0]?.key ?? null) => ({ key, wstate: "normal", bounds: null, active, tabs });
const st = (...windows) => ({ windows, groups: {} });
const canon = (s) => ({ windows: [...s.windows].sort((a, b) => a.key.localeCompare(b.key)), groups: s.groups });

test("T01 each event type changes state correctly", () => {
  let s = emptyState();
  s = apply(s, { type: "window.open", win: "w", wstate: "normal", bounds: null });
  s = apply(s, { type: "tab.open", win: "w", tab: "a", data: tab("a") });
  s = apply(s, { type: "tab.open", win: "w", tab: "b", data: tab("b") });
  s = apply(s, { type: "tab.navigate", tab: "a", url: "https://n.com", title: "n" });
  s = apply(s, { type: "tab.update", tab: "b", patch: { pinned: true } });
  s = apply(s, { type: "tabs.order", orders: { w: ["b", "a"] } });
  s = apply(s, { type: "tab.activate", win: "w", tab: "b" });
  equal(s.windows[0].tabs.map((t) => [t.key, t.url, t.pinned]), [["b", "https://b.com", true], ["a", "https://n.com", false]]);
  equal(s.windows[0].active, "b");
  s = apply(s, { type: "tab.close", tab: "a" });
  equal(s.windows[0].tabs.length, 1);
  equal(apply(s, { type: "window.close", win: "w" }).windows, []);
  equal(apply(s, { type: "tab.close", tab: "nope" }), s);
});

test("T02 diff then apply gives the new state, including cross-window moves", () => {
  const a = st(win("w1", [tab("a"), tab("b")]), win("w2", [tab("c")]));
  const b = st(win("w1", [tab("c"), tab("a", "https://z.com")], "c"), win("w3", [tab("b")]));
  equal(canon(applyAll(a, diff(a, b))), canon(b));
  equal(diff(b, b), []);
});

test("T04 1,000 random changes rebuild exactly", () => {
  let seed = 7;
  const rand = (n) => (seed = (seed * 48271) % 2147483647) % n;
  let current = emptyState();
  let rebuilt = emptyState();
  let k = 0;
  for (let i = 0; i < 1000; i++) {
    const next = structuredClone(current);
    const w = next.windows[rand(next.windows.length || 1)];
    const op = w ? rand(8) : 0;
    if (op === 0) next.windows.push(win(`w${++k}`, [tab(`t${++k}`)]));
    else if (op === 1) w.tabs.push(tab(`t${++k}`));
    else if (op === 2) w.tabs.splice(rand(w.tabs.length), 1);
    else if (op === 3) w.tabs[rand(w.tabs.length)].url = `https://u${i}.com`;
    else if (op === 4) w.tabs.reverse();
    else if (op === 5) w.active = w.tabs[rand(w.tabs.length)].key;
    else if (op === 6) {
      const target = next.windows[rand(next.windows.length)];
      target.tabs.push(w.tabs.shift());
    } else w.tabs[0].pinned = !w.tabs[0].pinned;
    next.windows = next.windows.filter((x) => x.tabs.length);
    rebuilt = applyAll(rebuilt, diff(current, next));
    equal(canon(rebuilt), canon(next), `step ${i}`);
    current = next;
  }
});

test("T08 redirects count once; single-page route change counts", () => {
  const head = { state: st(win("w", [tab("a", "https://a.com/")])), ids: { tab: { 1: "a" }, win: { 9: "w" }, group: {} } };
  const look = (url, status) => {
    const windows = [{ id: 9, state: "normal", tabs: [{ id: 1, index: 0, url, status, title: "x" }] }];
    return observe({ windows, groups: [] }, head, true, [], newKey).state.windows[0].tabs[0].url;
  };
  equal(look("https://redirect.com/", "loading"), "https://a.com/");
  equal(look("https://a.com/#/route", "complete"), "https://a.com/#/route");
});

test("T20 compare finds added, removed and moved", () => {
  const a = st(win("w1", [tab("a"), tab("b")]));
  const d = compare(a, st(win("w1", [tab("a")]), win("w2", [tab("c")])));
  equal([d.added.map((t) => t.key), d.removed.map((t) => t.key), d.moved.length], [["c"], ["b"], 0]);
  equal(compare(a, st(win("w1", [tab("a")]), win("w2", [tab("b")]))).moved.map((t) => t.key), ["b"]);
});

const ev = (type, key, t) => ({ type, tab: key, t, title: key, url: `https://${key}.com` });

test("T17 recap states exactly what happened", () => {
  const events = [ev("tab.open", "old", 0), ev("tab.open", "a", 1e7), ev("tab.open", "b", 1e7 + 1), ev("tab.activate", "a", 1e7 + 2), ev("tab.close", "b", 1e7 + 3)];
  equal(recap(events).lines, ["2 pages: a; b.", "Switched tabs 1 time.", "Last page you were on: a."]);
  equal(recap(events, new Set(["zzz"])), { from: null, lastAt: null, lines: ["No recorded activity yet."] });
});

test("T17 recap uses the real title, not the loading screen", () => {
  const events = [
    { type: "tab.open", tab: "a", t: 1, url: "https://x.com", title: "Just a moment..." },
    { type: "tab.update", tab: "a", t: 2, patch: { title: "Real page" } },
  ];
  const r = recap(events, new Set(["a"]));
  equal([r.from, r.lastAt, r.lines], [1, 1, ["1 page: Real page.", "Last page you were on: Real page."]]);
});

test("T18 recap never claims intent", () => {
  const text = recap([ev("tab.open", "a", 1), ev("tab.activate", "a", 2)]).lines.join(" ");
  ok(!/\b(want|wanted|trying|intend|planning|interested|researching|because|should)\b/i.test(text), text);
});

test("T19 replay keeps order and ends at the final state", () => {
  const a = st(win("w", [tab("a")]));
  const b = st(win("w", [tab("a"), tab("b")]));
  const c = st(win("w", [tab("b")]));
  const events = [...diff(emptyState(), a), ...diff(a, b), ...diff(b, c)].map((e, i) => ({ ...e, t: i }));
  const frames = replay(emptyState(), events);
  equal(frames.map((f) => f.text), ["Opened a", "Switched to a", "Opened b", "Closed a", "Switched to b"]);
  equal(frames.at(-1).tabs.map((t) => t.title), ["b"]);
});

test("T26 unsafe URL types blocked, secrets removed", () => {
  for (const u of ["javascript:alert(1)", "data:text/html,x", "chrome://settings"]) ok(!isRestorable(u), u);
  equal(sanitizeUrl("https://u:p@a.com/x?token=1&q=2"), "https://a.com/x?q=2");
  equal(sanitizeUrl("https://a.com/cb#access_token=abc"), "https://a.com/cb");
  equal(sanitizeUrl("https://a.com/?q=1#top"), "https://a.com/?q=1#top");
});
