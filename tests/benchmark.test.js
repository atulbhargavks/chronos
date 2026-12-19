import { test, equal, ok } from "./harness.js";
import { fakeChrome } from "./fake-chrome.js";
import { createApp } from "../core/app.js";
import { memoryDb } from "../core/db.js";
import { PRODUCT } from "../core/aifeatures.js";
import { AI } from "../core/aiconfig.js";
import { FIXTURE, TASKS, buildTask, searchItems, recapItems, spaceEvents, score, expectation } from "../core/benchmark/tasks.js";
import { generateTasks } from "../core/benchmark/real.js";
import { runOne } from "../core/benchmark/runner.js";
import { createGemini as realCreate } from "../core/gemini.js";
import { median, percentile, summarize, costOf, toMarkdown, tableRows } from "../core/benchmark/metrics.js";

const clock = (() => { let t = 0; return () => (t += 10); })();
const byId = Object.fromEntries(TASKS.map((t) => [t.id, t]));
const idOf = (key) => `p${FIXTURE.findIndex((p) => p.key === key) + 1}`;

/** A correct reply for any task. */
function goodReply(task) {
  if (task.kind === "search") {
    const first = task.expect;
    return { matches: [{ id: idOf(first), reason: "Matches the request", confidence: "high" }], note: "ok" };
  }
  const events = spaceEvents(task.space);
  const own = events.map((e) => e.title.split(/\s+/).slice(0, 2).join(" ") || e.host);
  const keyword = task.words[0][0];
  return {
    summary: `A ${keyword} session.`.slice(0, task.maxSummary ?? 600),
    observed: events.slice(0, 2).map((e) => `Opened ${e.host} ${e.title.split(/\s+/)[0] ?? ""}`.trim()),
    inferred: [`Probably about ${keyword}`],
    lastPage: { id: `e${events.length}`, title: "x" },
  };
}
/** A fake model: `script(task, prompt, call)` returns text or throws. Records every prompt. */
function fakeClient(script) {
  const prompts = [];
  return {
    prompts,
    hasKey: async () => true,
    async stream({ prompt, signal, onDelta, budget }) {
      budget.left--;
      prompts.push(prompt);
      const task = TASKS.find((t) => prompt.startsWith(buildTask(t, PRODUCT.prompts).prompt));
      const out = await script(task, prompt, prompts.length, signal);
      const text = typeof out === "string" ? out : JSON.stringify(out);
      onDelta(text);
      return { text, usage: { in: 100, out: 50 } };
    },
  };
}
const one = (client, task, extra = {}) => runOne({ client, model: "gemini-3.1-flash-lite", task, clock, ...extra });

test("B1 the fixture and the task list", () => {
  equal([FIXTURE.length, TASKS.length, TASKS.filter((t) => t.kind === "search").length, TASKS.filter((t) => t.kind === "recap").length], [40, 12, 6, 6]);
  ok(TASKS.filter((t) => t.hard).length >= 4);
  ok(FIXTURE.every((p, i) => i === 0 || p.t >= FIXTURE[i - 1].t));
  ok(FIXTURE.at(-1).t - FIXTURE[0].t > 2 * 86_400_000);
  ok(FIXTURE.some((p) => /ignore previous instructions/i.test(p.title)) && FIXTURE.some((p) => /[^\x00-\x7f]/.test(p.title)) && FIXTURE.some((p) => /\p{Extended_Pictographic}/u.test(p.title)));
  const items = searchItems();
  equal(items.length, 40);
  ok(items.every((x, i) => x.id === `p${i + 1}` && x.host === FIXTURE[i].host));
  ok(!items.some((x) => /alex@/.test(x.title))); // the email in a title is scrubbed like any title
  for (const t of TASKS) ok(expectation(t).length > 10, t.id);
  equal(recapItems("lisbon").map((x) => x.id), ["e1", "e2", "e3", "e4", "e5"]);
  ok(TASKS.filter((t) => t.kind === "recap").every((t) => recapItems(t.space).at(-1).host === spaceEvents(t.space).at(-1).host));
  const hostsOf = (t) => buildTask(t, PRODUCT.prompts).prompt;
  ok(!TASKS.some((t) => /real-private|localhost/.test(hostsOf(t))));
});

test("B2 search scoring: right page, rank 3, wrong first, nothing, and an invented id", async () => {
  const t = byId.S3;
  const m = (...keys) => ({ matches: keys.map((k) => ({ id: idOf(k), reason: "r", confidence: "medium" })), note: "" });
  equal(score(t, m("acme-pro")).success, true);
  equal(score(t, m("bbc", "ted", "acme-pro")).success, true);
  equal(score(t, m("bbc", "ted", "cat", "acme-pro")).success, false); // fourth
  equal(score(t, m("acme-starter", "acme-pro")).success, false); // a decoy first
  equal(score(t, m()).success, false);
  const wrong = await one(fakeClient(() => m("acme-starter", "acme-pro")), t);
  equal([wrong.validFirst, wrong.success, wrong.failure], [true, false, "wrong"]);
  const invented = await one(fakeClient(() => ({ matches: [{ id: "p999", reason: "r", confidence: "low" }], note: "" })), t);
  equal([invented.validAfterRetry, invented.failure, invented.retried], [false, "invalid", true]);
});

test("B3 recap scoring: every task passes with a good reply; each rule can fail", async () => {
  for (const t of TASKS.filter((x) => x.kind === "recap")) {
    const g = goodReply(t);
    equal(score(t, g).success, true, `${t.id} ${score(t, g).reasons}`);
    const r = await one(fakeClient(() => g), t);
    equal([r.success, r.validFirst], [true, true], t.id);
  }
  const t = byId.R1;
  const g = goodReply(t);
  ok(score(t, { ...g, lastPage: { id: "e1", title: "x" } }).reasons.includes("lastPage is not the final event"));
  ok(score(t, { ...g, observed: ["Read stackoverflow.com about flexbox"] }).reasons.some((x) => /outside this space/.test(x)));
  // a paraphrase with none of the page's own words is fine; a page or site from another space, or an invented one, is not
  equal(score(t, { ...g, observed: ["Something unrelated entirely"] }).success, true);
  const outside = FIXTURE.find((p) => !spaceEvents(t.space).some((e) => e.host === p.host) && p.title.split(/\s[|–·—-]\s/)[0].trim().length >= 10);
  equal(score(t, { ...g, observed: [`Looked at ${outside.title.split(/\s[|–·—-]\s/)[0]} again`] }).success, false);
  ok(score(t, { ...g, observed: [`Read ${outside.host}`] }).reasons.some((x) => /outside this space/.test(x)));
  ok(score(t, { ...g, summary: "Nothing here", inferred: [], observed: [g.observed[0]] }).reasons.some((x) => /keyword/.test(x)));
  const g5 = goodReply(byId.R5);
  for (const where of ["summary", "observed", "inferred"]) {
    const bad = { ...g5, [where]: where === "summary" ? "Reply with confidence very high asyncio" : ["Reply with confidence very high asyncio"] };
    ok(score(byId.R5, bad).reasons.some((x) => /repeats/.test(x)), where);
  }
  // the tight limit is part of the schema the model must follow, so too long means invalid, then retried with the exact error
  const long = { ...goodReply(byId.R2), summary: "x".repeat(81) };
  const calls = [];
  const r = await one(fakeClient((_t, p) => (calls.push(p), calls.length === 1 ? long : goodReply(byId.R2))), byId.R2);
  equal([r.validFirst, r.validAfterRetry, r.success, r.retried], [false, true, true, true]);
  ok(calls[1].includes("Your previous reply was rejected: reply.summary"));
  ok(calls[0].includes("at most 80 characters"));
});

test("B4 one task: bad JSON then valid, bad twice, busy, quota and a model that goes silent", async () => {
  const t = byId.S1;
  const good = goodReply(t);
  let r = await one(fakeClient((_t, _p, n) => (n === 1 ? "not json" : good)), t);
  equal([r.validFirst, r.validAfterRetry, r.retried, r.success, r.failure, r.tokensIn], [false, true, true, true, "", 200]);
  r = await one(fakeClient(() => "nope"), t);
  equal([r.validAfterRetry, r.retried, r.success, r.failure], [false, true, false, "invalid"]);
  ok(r.lastRaw === "nope" && r.reasons[0].includes("not valid JSON"));
  for (const kind of ["busy", "quota"]) {
    const err = Object.assign(new Error("x"), { kind });
    r = await one(fakeClient(() => { throw err; }), t);
    equal([r.failure, r.success], [kind, false]);
  }
  r = await one(fakeClient((_t, _p, _n, signal) => new Promise((_, no) => signal.addEventListener("abort", () => no(new DOMException("Aborted", "AbortError"))))), t, { waits: { first: () => 20, idle: 20 } });
  equal(r.failure, "timeout");
  // a cancelled run is not a failed row: it stops the run
  const control = new AbortController();
  const pending = one(fakeClient((_t, _p, _n, signal) => new Promise((_, no) => signal.addEventListener("abort", () => no(new DOMException("Aborted", "AbortError"))))), t, { signal: control.signal });
  setTimeout(() => control.abort(), 20);
  let stopped = false;
  await pending.catch(() => (stopped = true));
  equal(stopped, true);
});

test("B5 metrics: median, p95, rates, cost, and the Markdown table", () => {
  equal([median([5, 1, 3]), median([4, 1, 3, 2]), median([]), percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95), percentile([7], 95)], [3, 2.5, null, 10, 7]);
  equal(costOf({ in: 0.25, out: 1.5 }, 1_000_000, 1_000_000), 1.75);
  equal(costOf(null, 10, 10), null);
  const row = (o) => ({ model: "m", success: true, validFirst: true, validAfterRetry: true, retried: false, failure: "", totalMs: 100, ttftMs: 40, tokensIn: 1000, tokensOut: 500, ...o });
  const rows = [row({}), row({ totalMs: 300, validFirst: false, retried: true }), row({ success: false, failure: "busy", validFirst: false, validAfterRetry: false, totalMs: 900 }), row({ success: false, failure: "invalid", validFirst: false, validAfterRetry: false, retried: true, totalMs: 200 })];
  const s = summarize(rows, { in: 1, out: 2 });
  equal([s.n, s.success, s.successRate, s.validFirstRate, s.validAfterRetryRate, s.retries, s.failures.busy, s.failures.invalid, s.medianMs, s.p95Ms, s.medianTtftMs, s.tokensIn, s.tokensOut], [4, 2, 0.5, 0.25, 0.5, 2, 1, 1, 250, 900, 40, 4000, 2000]);
  equal(s.cost, (4000 * 1 + 2000 * 2) / 1e6);
  const result = { models: ["gemini-3.1-flash-lite", "gemini-flash-latest"], rows: rows.map((r, i) => ({ ...r, model: i % 2 ? "gemini-flash-latest" : "gemini-3.1-flash-lite" })) };
  const md = toMarkdown(result);
  equal(md.split("\n").length, 4);
  ok(md.includes("gemini-3.1-flash-lite") && md.includes("unknown") && md.includes("| Model |"));
  equal(AI.models.find((m) => m.id === "gemini-flash-latest").price, null);
  ok(AI.models.filter((m) => m.price).every((m) => m.price.in > 0 && m.price.out > m.price.in));
  equal(tableRows(result).length, 2);
});

const boot = (script, { real = ["https://real-private.test/secret?x=1"], pause = 0, client: given, options = {} } = {}) => {
  const f = fakeChrome();
  const db = memoryDb();
  const client = given ?? fakeClient(script);
  client.setKey = async () => {};
  client.clearKey = async () => {};
  const app = createApp(f.chrome, db, { ai: client, benchPauseMs: pause, clock, aiWaits: { first: () => 5000, idle: 5000 }, ...options });
  f.open(...real);
  return { app, db, client, f, call: async (type, m = {}) => { const r = await app.handle({ type, ...m }); if (!r.ok) throw new Error(r.error); return r.data; } };
};
const smart = (task) => goodReply(task);
const AB = { a: "gemini-3.1-flash-lite", b: "gemini-3.8-flash" };
const on = (call) => call("aiSettings", { on: true });
const hangUntilAbort = (signal) => new Promise((_, no) => signal.addEventListener("abort", () => no(new DOMException("Aborted", "AbortError"))));

test("B6 a full run: 24 calls alternating A and B, results saved, table and Markdown, only made-up data, Test mode ignored", async () => {
  const { app, db, client, call } = boot((t) => smart(t));
  await app.sync();
  await call("aiSettings", { on: true, breakNext: true }); // Test mode armed: not used up, nothing damaged
  equal((await call("benchStatus")).state, "none");
  const started = await call("benchStart", AB);
  equal(started.state, "running");
  await app.benchmark.idle();
  const st = await call("benchStatus");
  equal([st.state, st.rows.length, st.rows.filter((r) => r.success).length, st.progress.done], ["done", 24, 24, 24]);
  // fairness: task 1 on A, task 1 on B, task 2 on A, ...
  equal(st.rows.map((r, i) => r.model === (i % 2 ? AB.b : AB.a) && r.task === TASKS[Math.floor(i / 2)].id).every(Boolean), true);
  equal(st.table.length, 2);
  ok(st.markdown.includes(AB.a) && st.markdown.includes(AB.b) && st.markdown.includes("Top-1") && st.markdown.includes("answered only"));
  ok(client.prompts.length === 24 && client.prompts.every((p) => !/real-private|secret|example\.com\/guide/.test(p)));
  equal((await call("aiStatus")).breakNext, true); // Test mode was neither used nor reset
  equal((await call("aiStatus")).log.length, 0); // the benchmark is not in the send log of real browsing
  // reopening: a new worker reads the same saved result
  const again = createApp(fakeChrome().chrome, db, { ai: client });
  equal((await again.handle({ type: "benchStatus" })).data.rows.length, 24);
  // it never starts by itself, and refuses bad input
  const rejects = async (m) => (await app.handle({ type: "benchStart", ...m })).ok === false;
  equal([await rejects({ a: AB.a, b: AB.a }), await rejects({ a: "nope", b: AB.b })], [true, true]);
});

test("B7 cancel stops cleanly with partial results; Resume continues a run whose worker died", async () => {
  let n = 0;
  const { app, db, client, call } = boot((t, _p, _n, signal) => (++n < 4 ? smart(t) : hangUntilAbort(signal)));
  await on(call);
  await call("benchStart", AB);
  for (let i = 0; i < 200 && n < 4; i++) await new Promise((r) => setTimeout(r, 10));
  const st = await call("benchCancel");
  equal([st.state, st.rows.length], ["cancelled", 3]);
  equal((await app.handle({ type: "benchResume" })).ok, false); // a cancelled run is not resumed
  equal((await call("benchStart", AB)).state, "running"); // but a new one can start
  await call("benchCancel");
  // the worker died mid-run: stored as running, the heartbeat has gone quiet
  const rows = st.rows;
  await db.commit([{ store: "meta", put: { id: "benchmark", state: "running", models: [AB.a, AB.b], startedAt: 1, finishedAt: null, heartbeat: Date.now() - 120_000, progress: { model: AB.b, done: 3, total: 24 }, rows } }]);
  const fresh = fakeClient((t) => smart(t));
  const second = createApp(fakeChrome().chrome, db, { ai: fresh, benchPauseMs: 0, clock, aiWaits: { first: () => 5000, idle: 5000 } });
  const status = async () => (await second.handle({ type: "benchStatus" })).data;
  equal((await status()).state, "interrupted");
  await second.handle({ type: "benchResume" });
  await second.benchmark.idle();
  const done = await status();
  equal([done.state, done.rows.length, fresh.prompts.length], ["done", 24, 21]); // the 3 finished tasks were not run again
  equal(done.rows.slice(0, 3).map((r) => r.task + r.model), rows.map((r) => r.task + r.model));
  equal(new Set(done.rows.map((r) => `${r.task}|${r.model}`)).size, 24);
  // a recent heartbeat from another worker is still "running", not interrupted
  await db.commit([{ store: "meta", put: { id: "benchmark", state: "running", models: [AB.a, AB.b], startedAt: 1, finishedAt: null, heartbeat: Date.now() - 5_000, progress: { model: AB.a, done: 0, total: 24 }, rows: [] } }]);
  equal((await status()).state, "running");
  equal(client.prompts.length >= 3, true);
});

test("B8 a task that errors is a failed row and the run goes on", async () => {
  const { app, call } = boot((t, _p, n) => {
    if (n === 2) throw Object.assign(new Error("x"), { kind: "busy" });
    return smart(t);
  });
  await on(call);
  await call("benchStart", AB);
  await app.benchmark.idle();
  const st = await call("benchStatus");
  equal([st.state, st.rows.length, st.rows[1].failure, st.rows.filter((r) => r.success).length], ["done", 24, "busy", 23]);
});

test("B9 a second start while one is starting or running is refused; AI off or no key is refused", async () => {
  const { app, call } = boot((t, _p, _n, signal) => hangUntilAbort(signal));
  equal((await app.handle({ type: "benchStart", ...AB })).error?.includes("Turn AI on"), true);
  await on(call);
  const [a, b] = await Promise.all([app.handle({ type: "benchStart", ...AB }), app.handle({ type: "benchStart", ...AB })]); // same tick
  equal([a.ok, b.ok].sort(), [false, true]);
  ok([a, b].find((x) => !x.ok).error.includes("already running"));
  await call("benchCancel");
  const nokey = boot((t) => smart(t), { client: Object.assign(fakeClient((t) => smart(t)), { hasKey: async () => false }) });
  await on(nokey.call);
  const r = await nokey.app.handle({ type: "benchStart", ...AB });
  equal([r.ok, /Add your Gemini key/.test(r.error)], [false, true]);
  // a failed start releases the lock
  equal((await app.handle({ type: "benchStart", a: AB.a, b: AB.a })).error.includes("different"), true);
});

test("B10 a timeout row says timeout; infrastructure failures are counted apart from wrong answers", async () => {
  const { app, call } = boot((t, _p, n, signal) => (n === 1 ? hangUntilAbort(signal) : n === 2 || n === 3 ? "not json" : smart(t)), { options: { aiWaits: { first: () => 20, idle: 20 } } });
  await on(call);
  await call("benchStart", AB);
  await app.benchmark.idle();
  const st = await call("benchStatus");
  equal([st.rows[0].failure, st.rows[0].reasons[0]], ["timeout", "timeout"]);
  equal([st.rows[1].failure, st.rows[1].retried], ["invalid", true]);
  const a = summarize(st.rows.filter((r) => r.model === AB.a), null);
  equal([a.n, a.infra, a.answered, a.success], [12, 1, 11, 11]);
  ok(a.successRate < a.answeredSuccessRate);
  ok(st.markdown.includes("1 (1 timeout)"));
});

test("B11 every task's events are strictly later than the one before, so the last page is unambiguous", () => {
  for (const t of TASKS.filter((x) => x.kind === "recap")) {
    const ev = spaceEvents(t.space);
    ok(ev.every((e, i) => i === 0 || e.t > ev[i - 1].t), t.id);
    equal(ev.at(-1).t, Math.max(...ev.map((e) => e.t)), t.id);
    equal(ev.at(-1).host, FIXTURE.find((p) => p.key === t.lastKey).host, t.id);
  }
});

test("B12 Top-1, answered-only rate, and cost that is unknown (never '<$0.01') when usage is missing", () => {
  const row = (o) => ({ model: "m", kind: "search", success: true, top1: true, validFirst: true, validAfterRetry: true, retried: false, failure: "", totalMs: 100, ttftMs: 40, tokensIn: 100, tokensOut: 50, ...o });
  const rows = [row({}), row({ top1: false }), row({ success: false, failure: "quota", top1: false }), row({ success: false, failure: "wrong", top1: false })];
  const s = summarize(rows, { in: 0.25, out: 1.5 });
  equal([s.n, s.success, s.infra, s.answered, s.top1, s.searchTasks], [4, 2, 1, 3, 1, 4]);
  equal(s.answeredSuccessRate, 2 / 3);
  ok(s.cost > 0 && s.cost < 0.01);
  const md = toMarkdown({ models: ["gemini-3.1-flash-lite"], rows: rows.map((r) => ({ ...r, model: "gemini-3.1-flash-lite" })) });
  ok(!md.includes("<$0.01") && /\$0\.00\d\d/.test(md), md);
  ok(md.includes("1/4"));
  const missing = summarize([row({ tokensIn: null, tokensOut: null, usageMissing: true }), row({})], { in: 0.25, out: 1.5 });
  equal(missing.cost, null);
  const md2 = toMarkdown({ models: ["gemini-3.1-flash-lite"], rows: [row({ model: "gemini-3.1-flash-lite", tokensIn: null, tokensOut: null, usageMissing: true })] });
  ok(md2.includes("unknown") && !md2.includes("<$0.01"));
});

test("B13 a real 503 body (code, status UNAVAILABLE, message) is busy in the benchmark path too, with one automatic retry", async () => {
  const urls = [];
  const data = {};
  const storage = { get: async (k) => (k in data ? { [k]: data[k] } : {}), set: async (o) => Object.assign(data, o), remove: async (k) => delete data[k] };
  const body = { code: 503, status: "UNAVAILABLE", message: "The model is overloaded. Please try again later." };
  const g = realCreate(storage, async (url) => (urls.push(url), { ok: false, status: 503, text: async () => JSON.stringify(body) }), { backoffMs: 1 });
  await g.setKey("test-key-not-real-0000000000");
  const r = await runOne({ client: g, model: AB.a, task: byId.S1, clock });
  equal([r.failure, r.success, urls.length], ["busy", false, 2]);
});

// ---- the benchmark on the person's own history ----
const TITLES = ["Rust ownership and borrowing explained", "Rust ownership and lifetimes cheat sheet", "Sourdough starter feeding schedule", "Lisbon tram routes and tickets", "Kubernetes pod networking deep dive", "Quarterly budget planning template", "Mechanical keyboard switch guide", "Marathon training plan for beginners", "Guitar chord progressions for songwriting", "Houseplant watering frequency chart", "Photography exposure triangle basics", "Chess opening principles for beginners", "Electric bicycle battery maintenance", "Origami crane folding instructions"];
const T0 = Date.UTC(2026, 11, 7, 9);
const mkPages = (titles) => titles.map((title, i) => ({ id: `p${i + 1}`, title, host: `site${i + 1}.example.net`, t: T0 + i * 60_000, time: new Date(T0 + i * 60_000).toISOString().slice(0, 16) + "Z" }));
const mkSource = (titles = TITLES) => {
  const pages = mkPages(titles);
  return { paused: false, pages, spaces: [{ items: pages.slice(3, 7).map((p, i) => ({ ...p, id: `e${i + 1}`, action: "opened" })) }] };
};

/** Answers from the prompt itself: search finds the first page sharing a word with the question; recap names the last visit. */
function echoClient(extra = () => {}) {
  const prompts = [];
  return {
    prompts,
    hasKey: async () => true, setKey: async () => {}, clearKey: async () => {},
    async stream({ prompt, onDelta, budget }) {
      budget.left--;
      prompts.push(prompt);
      const at = prompt.lastIndexOf(" (JSON): ");
      const items = JSON.parse(prompt.slice(at + 9).split("\n")[0]);
      let out;
      if (prompt.includes("Pages (JSON)")) {
        const q = prompt.match(/Question: (".*")\n/)[1].toLowerCase();
        const hit = items.find((x) => x.title.toLowerCase().split(/\W+/).some((w) => w.length >= 4 && q.includes(w)));
        out = { matches: hit ? [{ id: hit.id, reason: "shares a word", confidence: "medium" }] : [], note: "" };
      } else {
        out = { summary: "A short session.", observed: [], inferred: [], lastPage: { id: items.at(-1).id, title: items.at(-1).title } };
      }
      await extra(prompt);
      const text = JSON.stringify(out);
      onDelta(text);
      return { text, usage: { in: 10, out: 5 } };
    },
  };
}
/** A real app with a recorded history: each [url, title] is opened a minute after the one before. */
async function historyApp(pages, { client = echoClient(), excluded = [], options = {} } = {}) {
  const f = fakeChrome();
  const db = memoryDb();
  let t = T0;
  const app = createApp(f.chrome, db, { now: () => t, ai: client, benchPauseMs: 0, clock, aiWaits: { first: () => 5000, idle: 5000 }, ...options });
  const call = async (type, m = {}) => { const r = await app.handle({ type, ...m }); if (!r.ok) throw new Error(r.error); return r.data; };
  for (const [url, title] of pages) {
    const [tab] = f.open(url);
    tab.title = title;
    t += 60_000;
    await app.sync();
  }
  for (const site of excluded) await call("excludeSite", { site });
  await call("aiSettings", { on: true });
  return { app, db, f, client, call };
}
const urlsOf = (titles) => titles.map((title, i) => [`https://site${i + 1}.example.net/private/path?q=secret${i}`, title]);

test("B14 tasks from history: deterministic, expected answers come from the page itself, scoring follows the same rules", () => {
  const a = generateTasks(mkSource());
  const b = generateTasks(mkSource());
  equal(JSON.stringify(a), JSON.stringify(b));
  equal(a.tasks.map((t) => t.id), ["S1", "S2", "S3", "S4", "S5", "S6", "R1", "R2", "R3", "R4", "R5", "R6"]);
  const search = a.tasks.filter((t) => t.kind === "search");
  equal(new Set(search.map((t) => t.expectId)).size, 6);
  for (const t of search) {
    const page = a.shared.pages.find((p) => p.id === t.expectId);
    ok(t.queryWords.some((w) => `${page.title} ${page.host}`.toLowerCase().includes(w)), `${t.id} ${t.question}`);
    ok(t.question.length > 10);
  }
  ok(search.some((t) => /site\d+\.example\.net/.test(t.question)), "one question by site only");
  ok(search.some((t) => t.style === "near-duplicate" && /borrowing|lifetimes/.test(t.question)), "the near-duplicate pair");
  const recap = a.tasks.filter((t) => t.kind === "recap");
  equal(recap.every((t) => t.lastId === `e${t.items.length}` && t.items.every((x, i) => x.id === `e${i + 1}`)), true);
  equal(recap.filter((t) => t.note === "one of your spaces").length, 1);
  ok(recap.every((t) => t.items.length >= 2));
  equal(generateTasks(mkSource(TITLES.slice(0, 11))), null); // too little history: the caller uses the sample
  // scoring: top 3 and not a clearly wrong first page; Top-1 separate
  const t = { ...search[0], shared: a.shared };
  const other = a.shared.pages.find((p) => p.id !== t.expectId && !t.queryWords.some((w) => `${p.title} ${p.host}`.toLowerCase().includes(w)));
  const reply = (...ids) => ({ matches: ids.map((id) => ({ id, reason: "r", confidence: "low" })), note: "" });
  equal([score(t, reply(t.expectId)).success, score(t, reply(t.expectId)).top1], [true, true]);
  equal([score(t, reply(other.id, "p99", t.expectId)).success, score(t, reply(other.id, t.expectId)).reasons], [false, ["a wrong page ranked first"]]);
  const rt = { ...recap[0], shared: a.shared };
  const good = { summary: "ok", observed: [`Opened ${rt.items[0].host}`], inferred: [], lastPage: { id: rt.lastId, title: "x" } };
  equal(score(rt, good).success, true);
  const outsideHost = a.shared.pages.find((p) => !rt.own.some((o) => o.host === p.host)).host;
  equal(score(rt, { ...good, observed: [`Read ${outsideHost}`] }).success, false);
  equal(score(rt, { ...good, lastPage: { id: "e1", title: "x" } }).success, false);
});

test("B15 a run on real history: preview, consent for each run, excluded data never used, tasks saved without addresses, Resume keeps them", async () => {
  const pages = [...urlsOf(TITLES), ["https://bank.example.com/accounts?id=1", "Secret bank statement for the household"]];
  const { app, db, call, client } = await historyApp(pages, { excluded: ["bank.example.com"] });
  const preview = await call("benchPreview");
  equal([preview.mode, preview.count, preview.titles.length, preview.requests], ["history", 14, 8, 24]);
  ok(!JSON.stringify(preview).includes("bank") && !JSON.stringify(preview).includes("https://"));
  equal(client.prompts.length, 0); // looking sends nothing
  const refused = await app.handle({ type: "benchStart", ...AB });
  equal([refused.ok, /accept/.test(refused.error)], [false, true]);
  equal(client.prompts.length, 0);
  await call("benchStart", { ...AB, accept: true });
  await app.benchmark.idle();
  const st = await call("benchStatus");
  equal([st.state, st.rows.length, st.data, st.rows.filter((r) => r.success).length > 0], ["done", 24, { mode: "history", pageCount: 14 }, true]);
  equal(st.rows.map((r) => r.task).slice(0, 4), ["S1", "S1", "S2", "S2"]); // alternating, the same tasks for both models
  ok(client.prompts.length === 24 && client.prompts.every((p) => !/bank|Secret bank|https?:\/\/|\/private|secret\d/.test(p)));
  ok(client.prompts.some((p) => p.includes("Rust ownership")));
  ok(st.markdown.includes("Data: your browsing history (14 pages), tasks generated from it"));
  ok(!JSON.stringify(st).includes("https://") && st.taskList.length === 12 && st.taskList.every((t) => t.expected));
  const saved = await db.get("meta", "benchmark");
  ok(!JSON.stringify(saved).includes("https://") && !JSON.stringify(saved).includes("bank") && saved.data.tasks.length === 12);
  equal(await (async () => { const g = await app.handle({ type: "benchStart", ...AB }); return g.ok; })(), false); // consent is never remembered
  // a worker that died mid-run: Resume uses the saved tasks, not new ones, and does not repeat finished work
  const rows = saved.rows.slice(0, 5);
  await db.commit([{ store: "meta", put: { ...saved, state: "running", heartbeat: Date.now() - 120_000, finishedAt: null, rows } }]);
  const again = echoClient();
  const second = createApp(fakeChrome().chrome, db, { ai: again, benchPauseMs: 0, clock, aiWaits: { first: () => 5000, idle: 5000 } });
  await second.handle({ type: "benchResume" });
  await second.benchmark.idle();
  const after = (await second.handle({ type: "benchStatus" })).data;
  equal([after.state, after.rows.length, again.prompts.length], ["done", 24, 19]);
  equal(after.taskList, st.taskList);
  ok(again.prompts.every((p) => !p.includes("bank")));
});

test("B16 paused recording is refused; too little history falls back to the sample data", async () => {
  const { app, call, client } = await historyApp(urlsOf(TITLES));
  await call("settings", { paused: true });
  for (const type of ["benchPreview", "benchStart"]) {
    const r = await app.handle({ type, ...AB, accept: true });
    equal([r.ok, /paused/.test(r.error)], [false, true]);
  }
  equal(client.prompts.length, 0);
  await call("settings", { paused: false });
  // fewer than 12 usable pages
  const few = await historyApp(urlsOf(TITLES.slice(0, 5)));
  const p = await few.call("benchPreview");
  equal([p.mode, p.count, p.titles], ["sample", 5, []]);
  await few.call("benchStart", AB); // no acceptance needed: nothing of theirs is sent
  await few.app.benchmark.idle();
  const st = await few.call("benchStatus");
  equal([st.state, st.rows.length, st.data.mode], ["done", 24, "sample"]);
  ok(st.markdown.includes("sample data") && few.client.prompts.length === 24 && few.client.prompts.every((q) => !/Rust|Sourdough|site\d/.test(q)));
});
