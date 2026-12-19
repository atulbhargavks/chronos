import { test, equal, ok, rejects } from "./harness.js";
import { fakeChrome } from "./fake-chrome.js";
import { newKey } from "./helpers.js";
import { createApp } from "../core/app.js";
import { memoryDb } from "../core/db.js";
import { redact, payload } from "../core/redact.js";
import { check, forModel, streamedString, parseReply } from "../core/validate.js";
import { createGemini as realCreate } from "../core/gemini.js";
const createGemini = (storage, fetchImpl, options) => realCreate(storage, fetchImpl, { backoffMs: 1, ...options });
import { AI } from "../core/aiconfig.js";
import { runValidated } from "../core/aischemas.js";
import { servePort } from "../core/aiport.js";
import { UserError, AiError, mask } from "../core/errors.js";

const KEY = "AIzaSy-NOT-A-REAL-KEY-for-tests-12345";
const GOOD_SEARCH = (id = "p1") => JSON.stringify({ matches: [{ id, reason: "Looks right", confidence: "high" }], note: "ok" });
const GOOD_RECAP = (id = "e1", title = "EVIL title from the model") =>
  JSON.stringify({ summary: "You read two pages.", observed: ["Opened a page"], inferred: ["Probably researching"], lastPage: { id, title } });

/** A model that needs no network. Each reply is a string, or a function that can wait for cancelling. */
function fakeAi(replies) {
  const calls = [];
  let key = null;
  return {
    calls,
    hasKey: async () => !!key,
    setKey: async (k) => {
      key = k;
    },
    clearKey: async () => {
      key = null;
    },
    probe: async () => ({ route: "fake", http: 200 }), // Test key: does not count as a model call
    async stream({ model, prompt, schema, signal, onDelta }) {
      calls.push({ model, prompt, schema });
      const reply = replies[calls.length - 1];
      if (typeof reply === "function") return reply({ signal, onDelta });
      for (let i = 0; i < reply.length; i += 9) {
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        onDelta(reply.slice(i, i + 9));
        await Promise.resolve();
      }
      return { text: reply, usage: { in: 100, out: 20 } };
    },
  };
}

async function boot(replies, { urls = ["https://docs.example.com/guide", "https://shop.example.net/cart"], excluded = [], custom, waits } = {}) {
  const f = fakeChrome();
  const ai = custom ?? fakeAi(replies);
  let t = new Date(2026, 11, 7, 9, 0).getTime();
  let ms = 0;
  const db = memoryDb();
  const app = createApp(f.chrome, db, { now: () => t, makeKey: newKey, ai, clock: () => (ms += 5), aiWaits: waits });
  const call = async (type, args = {}) => {
    const r = await app.handle({ type, ...args });
    if (!r.ok) throw new Error(r.error);
    return r.data;
  };
  const tabs = f.open(...urls);
  t += 60_000;
  await app.sync();
  for (const site of excluded) await call("excludeSite", { site });
  await call("aiSaveKey", { key: KEY });
  await call("aiSettings", { on: true, search: true, recap: true, accept: "search" });
  await call("aiSettings", { accept: "recap" });
  const ask = async (msg, signal = new AbortController().signal) => {
    const events = [];
    await app.ai.run(msg, { send: (e) => events.push(e), signal });
    return events;
  };
  return { f, ai, app, db, call, ask, tabs, tick: async () => ((t += 60_000), app.sync()) };
}

test("AI1 bad JSON, then good JSON: exactly one retry, carrying the error", async () => {
  const { ai, ask, call } = await boot(["this is not json", GOOD_SEARCH()]);
  const events = await ask({ feature: "search", q: "the guide" });
  equal(ai.calls.length, 2);
  ok(ai.calls[1].prompt.includes("was rejected: The reply was not valid JSON"), ai.calls[1].prompt.slice(-200));
  equal(events.map((e) => e.type), ["start", "retry", "done"]);
  equal(events.at(-1).result.matches[0].host, "docs.example.com");
  const [entry] = (await call("aiStatus")).log;
  equal([entry.firstTry, entry.afterRetry, entry.sends, entry.outcome, entry.items], [false, true, 2, "ok", 2]);
  ok(entry.ttftMs !== null && entry.tokensIn === 200, JSON.stringify(entry));
});

test("AI2 two failures stop after one retry and say so plainly", async () => {
  const { ai, ask, call } = await boot(["nope", '{"matches": 5}']);
  const events = await ask({ feature: "search", q: "x" });
  equal(ai.calls.length, 2);
  const { trace, ...failure } = events.at(-1);
  equal(failure, { type: "error", message: "AI could not give a usable answer.", retry: true });
  equal(trace.attempts.length, 2);
  ok(ai.calls[1].prompt.includes("was rejected: The reply was not valid JSON"));
  equal((await call("aiStatus")).log[0].outcome, "invalid");
});

test("AI3 an id the model invented is rejected and sent back as an error", async () => {
  const { ai, ask } = await boot([GOOD_SEARCH("zzz9"), GOOD_SEARCH("p2")]);
  const events = await ask({ feature: "search", q: "cart" });
  ok(ai.calls[1].prompt.includes('"zzz9", which is not in the list'));
  equal(events.at(-1).result.matches.map((m) => m.id), ["p2"]);
});

test("AI4 only titles and sites leave: no excluded site, path, query or token", async () => {
  const { ai, ask } = await boot([GOOD_SEARCH()], {
    urls: ["https://www.bank.com/accounts/12345", "https://ok.example.com/private/path?q=1&session=SESS#id_token=TOPSECRET", "chrome://settings/", "https://plain.example.org/"],
    excluded: ["bank.com"],
  });
  await ask({ feature: "search", q: "anything" });
  const sent = ai.calls[0].prompt;
  for (const bad of ["bank", "12345", "private", "path", "q=1", "SESS", "id_token", "TOPSECRET", "chrome:", "settings"]) ok(!sent.includes(bad), bad);
  ok(sent.includes("ok.example.com") && sent.includes("plain.example.org"));
  const raw = [
    { url: "https://a.com/x?token=1#id_token=2", title: "T\u0000itle   with\nbreaks " + "y".repeat(300), t: 1 },
    { url: "javascript:alert(1)", title: "no", t: 2 },
    { url: "file:///c:/secret.txt", title: "no", t: 3 },
    { url: "https://login.bank.com/", title: "no", t: 4 },
  ];
  const out = redact(raw, { excluded: ["bank.com"] });
  equal(out.length, 1);
  ok(out[0].title.length <= 120 && !/[\u0000\n]/.test(out[0].title));
  const sentPayload = payload(out);
  ok(!/token|\/x|file|bank/.test(sentPayload), sentPayload);
  equal(redact(raw, { paused: true }), []);
});

test("AI5 the payload is capped and keeps the newest pages", async () => {
  const many = Array.from({ length: 450 }, (_, i) => ({ url: `https://s${i}.com/`, title: `Page ${i}`, t: i + 1 }));
  const out = redact(many);
  equal([out.length, out[0].title, out.at(-1).title, out[0].id], [300, "Page 150", "Page 449", "p1"]);
});

test("AI6 cancelling mid-stream stops it, makes no retry, and is logged without content", async () => {
  let release;
  const waiting = ({ signal, onDelta }) =>
    new Promise((_, reject) => {
      onDelta('{"summary":"Reading about');
      release = () => signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      release();
    });
  const { ai, app, ask, call } = await boot([waiting, GOOD_RECAP()]);
  const ws = await call("createWorkspace", { name: "W", keys: (await call("overview")).open.map((t) => t.key) });
  const control = new AbortController();
  const events = [];
  const running = app.ai.run({ feature: "recap", id: ws }, { send: (e) => events.push(e), signal: control.signal });
  await new Promise((r) => setTimeout(r, 10));
  control.abort();
  await running;
  equal(events.map((e) => e.type), ["start", "delta", "cancelled"]);
  equal(ai.calls.length, 1);
  const [entry] = (await call("aiStatus")).log;
  equal(entry.outcome, "cancelled");
  ok(!JSON.stringify(entry).includes("Reading"));
});

test("AI7 recap streams its summary first, and shows our titles, not the model's", async () => {
  const { ask, call } = await boot([GOOD_RECAP("e2")]);
  const ws = await call("createWorkspace", { name: "W", keys: (await call("overview")).open.map((t) => t.key) });
  const events = await ask({ feature: "recap", id: ws });
  const shown = events.filter((e) => e.type === "delta").map((e) => e.text);
  ok(shown.length > 2 && GOOD_RECAP().includes('"summary":"' + shown[1]) , shown.join("|"));
  equal(shown.at(-1), "You read two pages.");
  const { lastPage } = events.at(-1).result;
  ok(lastPage.title !== "EVIL title from the model" && lastPage.host.endsWith("example.net"), JSON.stringify(lastPage));
});

test("AI8 nothing is sent before the preview is accepted, or while paused or switched off", async () => {
  const f = fakeChrome();
  const ai = fakeAi([GOOD_SEARCH()]);
  const app = createApp(f.chrome, memoryDb(), { makeKey: newKey, ai });
  const call = async (type, args = {}) => {
    const r = await app.handle({ type, ...args });
    if (!r.ok) throw new Error(r.error);
    return r.data;
  };
  f.open("https://docs.example.com/");
  await app.sync();
  const run = async () => {
    const events = [];
    await app.ai.run({ feature: "search", q: "docs" }, { send: (e) => events.push(e), signal: new AbortController().signal });
    return events.at(-1).message;
  };
  equal(await run(), "Turn this AI feature on in Settings first.");
  await call("aiSaveKey", { key: KEY });
  await call("aiSettings", { on: true, search: true });
  const preview = await call("aiPreview", { feature: "search", q: "docs" });
  ok(preview.count === 1 && preview.text.includes("docs.example.com"));
  equal(await run(), "Please review what will be sent, and accept it, first.");
  await call("aiSettings", { accept: "search" });
  await call("settings", { paused: true });
  equal(await run(), "Recording is paused, so nothing is sent to AI.");
  equal(ai.calls.length, 0);
});

test("AI9 the key never reaches the panel, the database or a log", async () => {
  const { app, call, db } = await boot([GOOD_SEARCH()]);
  const seen = [];
  const port = { onMessage: { addListener: (fn) => (port.fire = fn) }, onDisconnect: { addListener() {} }, postMessage: (m) => seen.push(m) };
  servePort(app, port);
  await port.fire({ type: "run", feature: "search", q: "guide" });
  seen.push(await call("aiStatus"), await call("overview"), await call("aiSaveKey", { key: KEY }), await call("aiPreview", { feature: "search", q: "a" }));
  equal(seen.some((m) => m.type === "done"), true);
  ok(!JSON.stringify(seen).includes(KEY));
  ok(!JSON.stringify(Object.values(db.data).map((m) => [...m.values()])).includes(KEY));
  await rejects(() => call("aiSaveKey", { key: "short" }), /does not look like/);
});

/** The few event shapes older tests write by hand, as the real generateContent stream sends them. */
const toGen = (e) =>
  e.event_type === "step.delta" && e.delta?.text !== undefined ? { candidates: [{ content: { parts: [{ text: e.delta.text }] } }] }
  : e.event_type === "interaction.completed" ? { usageMetadata: { promptTokenCount: e.interaction?.usage?.total_input_tokens, candidatesTokenCount: e.interaction?.usage?.total_output_tokens } }
  : e;
const sse = (events, size = 7) => {
  const text = events.map(toGen).map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
  const chunks = [];
  for (let i = 0; i < text.length; i += size) chunks.push(new TextEncoder().encode(text.slice(i, i + size)));
  return { ok: true, status: 200, body: { getReader: () => ({ read: async () => (chunks.length ? { value: chunks.shift(), done: false } : { value: undefined, done: true }) }) } };
};
const memoryStorage = (init = {}) => {
  const data = { ...init };
  return { get: async (k) => (k in data ? { [k]: data[k] } : {}), set: async (o) => Object.assign(data, o), remove: async (k) => delete data[k], data };
};

test("AI10 the Gemini client streams, keeps the key in a header, and sends the schema", async () => {
  const storage = memoryStorage();
  const requests = [];
  const replies = [
    sse([
      { event_type: "step.delta", delta: { text: '{"a":' } },
      { event_type: "step.delta", delta: { text: "1}" } },
      { event_type: "interaction.completed", interaction: { usage: { total_input_tokens: 11, total_output_tokens: 4 } } },
    ]),
  ];
  const net = async (url, init) => (requests.push({ url, init }), replies.shift());
  const gemini = createGemini(storage, net);
  await rejects(() => gemini.stream({ model: "m", prompt: "p", schema: {}, onDelta() {} }), /Add your Gemini key/);
  await gemini.setKey(KEY);
  const got = [];
  const r = await gemini.stream({ model: "gemini-3.8-flash", prompt: "p", schema: forModel({ type: "object", properties: { s: { type: "string", maxLength: 5 } } }), onDelta: (t) => got.push(t) });
  equal([r.text, got.length, r.usage], ['{"a":1}', 2, { in: 11, out: 4 }]);
  const [{ url, init }] = requests;
  const body = JSON.parse(init.body);
  ok(url.includes("/models/gemini-3.8-flash:streamGenerateContent?alt=sse") && !url.includes(KEY) && init.headers["x-goog-api-key"] === KEY && !init.headers["Api-Revision"]);
  equal([body.generationConfig.responseMimeType, body.contents[0].parts[0].text], ["application/json", "p"]);
  ok(!JSON.stringify(body.generationConfig.responseSchema).includes("maxLength"));

  replies.push({ ok: false, status: 429 });
  const err = await gemini.stream({ model: "m", prompt: "p", schema: {}, onDelta() {} }).catch((e) => e);
  ok(err instanceof UserError && !err.message.includes(KEY) && /No free quota for this model on your key \(try Flash-Lite or add billing\)/.test(err.message));
  await gemini.clearKey();
  equal(await gemini.hasKey(), false);
});

test("AI11 the validator and the live summary reader", () => {
  const schema = { type: "object", required: ["a"], properties: { a: { type: "array", maxItems: 2, items: { type: "string", minLength: 2 } }, c: { enum: ["x", "y"] } }, additionalProperties: false };
  equal(check({ a: ["ok"] }, schema), "");
  equal(check({}, schema), "reply.a is missing");
  equal(check({ a: ["ok", "ok", "ok"] }, schema), "reply.a has more than 2 items");
  equal(check({ a: ["k"] }, schema), "reply.a[0] is too short");
  equal(check({ a: [], c: "z" }, schema), "reply.c must be one of x, y");
  equal(check({ a: [], d: 1 }, schema), "reply.d is not allowed");
  ok(parseReply("```json\n{}\n```").error);
  equal(streamedString('{"summary":"Hel', "summary"), "Hel");
  equal(streamedString('{"summary":"He said \\"hi\\"\\nand \\u00e9', "summary"), 'He said "hi"\nand é');
  equal(streamedString('{"summary":"cut \\', "summary"), "cut ");
  equal(streamedString('{"other":1', "summary"), "");
});

const bodyOf = (status, message, error = "INVALID_ARGUMENT") => ({ ok: false, status, text: async () => JSON.stringify({ error: { status: error, message } }) });
/** A Gemini client whose network is a list of canned replies. */
async function client(replies) {
  const requests = [];
  const g = createGemini(memoryStorage(), async (url, init) => {
    requests.push(url);
    const r = replies.shift();
    if (r instanceof Error) throw r;
    return r;
  });
  await g.setKey(KEY);
  const ask = (extra = {}) => g.stream({ model: "m", prompt: "p", schema: {}, onDelta() {}, ...extra }).catch((e) => e);
  return { g, requests, ask };
}

test("AI12 errors are told apart: a bad key never retries or falls back, and each says what happened", async () => {
  const cases = [
    [{ ok: false, status: 401 }, "key", /key was not accepted/],
    [bodyOf(400, "API key not valid. Please pass a valid API key."), "key", /key was not accepted/],
    [bodyOf(403, "denied", "PERMISSION_DENIED"), "key", /key was not accepted/],
    [bodyOf(404, "models/zzz is not found for API version v1beta", "NOT_FOUND"), "model", /isn't available for new keys\. Pick another/],
    [{ ok: false, status: 429 }, "quota", /billing/],
    [bodyOf(402, "Your prepayment credits are depleted.", "UNKNOWN"), "billing", /needs billing credits/],
    [bodyOf(400, "Your prepayment credits are depleted. Add funds."), "billing", /Try Flash/],
    [bodyOf(412, "precondition", "FAILED_PRECONDITION"), "other", /could not process/],
    [new TypeError("Failed to fetch"), "network", /Could not reach/],
  ];
  for (const [reply, kind, text] of cases) {
    const { requests, ask } = await client([reply]);
    const err = await ask();
    equal([err.kind, requests.length], [kind, 1], JSON.stringify(kind));
    ok(!err.detail.includes(KEY));
    ok(text.test(err.message) && !err.message.includes(KEY), err.message);
  }
  const { requests, ask } = await client([{ ok: false, status: 404 }]);
  equal([(await ask()).kind, requests.length], ["route", 1]); // there is one route, so nothing falls back
});

test("AI13 one ask costs at most two requests, whether it retries on busy, on a bad reply, or both", async () => {
  const route = bodyOf(503, "The model is overloaded.", "UNAVAILABLE");
  const text = (t) => sse([{ candidates: [{ content: { parts: [{ text: t }] } }] }]);
  const run = async (replies) => {
    const net = await client(replies);
    const s = await boot([], { custom: net.g });
    const events = await s.ask({ feature: "search", q: "docs" });
    return [events.at(-1), net.requests.length];
  };
  const [bad, n1] = await run([route, text("not json"), text(GOOD_SEARCH())]);
  equal([bad.type, bad.message, n1], ["error", "AI could not give a usable answer.", 2]);
  const retried = await run([sse([{ event_type: "step.delta", delta: { type: "text", text: "nope" } }]), sse([{ event_type: "step.delta", delta: { type: "text", text: GOOD_SEARCH() } }])]);
  equal([retried[0].type, retried[1]], ["done", 2]);
});

test("AI14 a 200 reply carrying an error, or no text, is an error and makes no further call", async () => {
  let net = await client([sse([{ type: "error", error: { code: 429, status: "RESOURCE_EXHAUSTED" } }])]);
  let err = await net.ask();
  equal([err.kind, net.requests.length], ["quota", 1]);
  net = await client([sse([{ event_type: "step.start" }, { event_type: "interaction.completed", interaction: { usage: {} } }])]);
  err = await net.ask();
  equal([err.kind, net.requests.length], ["empty", 1]);
  const debug = console.debug;
  const unknown = [];
  console.debug = (...a) => unknown.push(a.join(" "));
  try {
    net = await client([sse([{ candidates: [{ content: { parts: [{ text: "{}" }] } }] }, { type: "brand.new", secret: "never logged" }])]);
    equal((await net.ask()).text, "{}");
  } finally {
    console.debug = debug;
  }
  equal(unknown.length, 1);
  ok(unknown[0].includes("brand.new") && !unknown[0].includes("never logged"));
});

test("AI15 titles are scrubbed of emails, tokens and address-like text", () => {
  const titles = [
    "mail bob@example.com about x",
    "token abcDEF1234567890abcdefXYZ12 here",
    "docs.site.com/path/deep?x=1 notes",
    "see foo.bar/baz now",
    "https://z.com/a?b=c title",
    "plain words stay: Quarterly plan",
    "a".repeat(40),
  ];
  const out = redact(titles.map((title, i) => ({ url: "https://ok.com/", title, t: i + 1 })));
  const sent = payload(out);
  for (const bad of ["bob@", "abcDEF", "/path", "x=1", "/baz", "b=c", "aaaaaaaa"]) ok(!sent.includes(bad), bad);
  ok(sent.includes("Quarterly plan") && sent.includes("docs.site.com"));
});

test("AI16 a panel that closes mid-send neither throws nor double-logs", async () => {
  const { app, call } = await boot([GOOD_SEARCH()]);
  let sent = 0;
  await app.ai.run({ feature: "search", q: "x" }, {
    send: () => {
      if (++sent > 1) throw new Error("Attempting to use a disconnected port object");
    },
    signal: new AbortController().signal,
  });
  equal((await call("aiStatus")).log.length, 1);
});

test("AI17 consent ends when AI is switched off or the key is cleared", async () => {
  const { call } = await boot([]);
  equal((await call("aiStatus")).accepted, { search: true, recap: true });
  equal((await call("aiSettings", { on: false })).accepted, { search: false, recap: false });
  await call("aiSettings", { on: true, accept: "search" });
  equal((await call("aiClearKey")).accepted, { search: false, recap: false });
});

test("AI18 Test key says plainly what happened, with no user data in the request", async () => {
  const outcomes = [
    [null, "accepted", /Key accepted\. .*ms/],
    [new AiError("x", "key"), "key", /not accepted/],
    [new AiError("x", "model"), "model", /isn't available for new keys/],
    [new AiError("x", "quota"), "quota", /billing/],
    [new AiError("x", "billing"), "billing", /Try Flash-Lite or add credits/],
    [new AiError("x", "network"), "network", /Could not reach/],
    [new UserError("Gemini could not process the request."), "other", /could not process/],
  ];
  { // no key saved: a plain answer, nothing sent
    const custom = { hasKey: async () => false, setKey: async () => {}, clearKey: async () => {}, probe: async () => { throw new Error("must not be called"); } };
    const { call } = await boot([], { custom });
    const r = await call("aiTestKey");
    equal([r.outcome, r.message], ["nokey", "Add your Gemini key first."]);
  }
  for (const [error, outcome, text] of outcomes) {
    const prompts = [];
    const custom = { hasKey: async () => true, setKey: async () => {}, clearKey: async () => {}, probe: async (args) => { prompts.push(JSON.stringify(args)); if (error) throw error; return { route: "generateContent (no stream)", http: 200 }; } };
    const { call } = await boot([], { custom });
    const r = await call("aiTestKey");
    equal(r.outcome, outcome);
    ok(text.test(r.message) && Number.isFinite(r.ms), r.message);
    ok(!prompts[0].includes("example"), prompts[0]);
  }
});

test("AI19 a model that goes silent ends as an interruption, once, and is stopped", async () => {
  let stopped = false;
  const silent = ({ signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => ((stopped = true), reject(new DOMException("Aborted", "AbortError")))));
  const { ai, ask, call } = await boot([silent, GOOD_SEARCH()], { waits: { first: () => 20, idle: 20 } });
  const events = await ask({ feature: "search", q: "x" });
  const { detail, ...last } = events.at(-1);
  equal(last, { type: "error", message: "The AI connection was interrupted.", retry: true });
  ok(/last stage: worker received the ask/.test(detail), detail);
  equal([ai.calls.length, stopped, (await call("aiStatus")).log.length], [1, true, 1]);
});

test("AI20 the worker pings while it waits, and a closed panel stops the model call", async () => {
  const seen = [];
  let aborted = false;
  const app = { ai: { run: async (m, { signal }) => { await new Promise((r) => signal.addEventListener("abort", r)); aborted = true; } } };
  let fire;
  let close;
  const port = { onMessage: { addListener: (fn) => (fire = fn) }, onDisconnect: { addListener: (fn) => (close = fn) }, postMessage: (m) => seen.push(m) };
  servePort(app, port, { pingMs: 5 });
  fire({ type: "run" });
  await waitFor(() => seen.filter((m) => m.type === "ping").length >= 2, "pings");
  close();
  await new Promise((r) => setTimeout(r, 10));
  const after = seen.length;
  await new Promise((r) => setTimeout(r, 30));
  equal([aborted, seen.length], [true, after]);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, label = "the panel", ms = 4000) => {
  for (let t = 0; t < ms; t += 25) {
    const v = fn();
    if (v) return v;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${label}`);
};

test("AI21 only a click starts an AI call: refreshes never do, after Not now or Cancel", async () => {
  const frame = Object.assign(document.createElement("iframe"), { src: "demo.html" });
  frame.style.cssText = "width:420px;height:600px";
  document.body.append(frame);
  try {
    const w = await waitFor(() => frame.contentWindow?.demoAi && frame.contentDocument.querySelector("#spaceList li.card") && frame.contentWindow);
    const d = frame.contentDocument;
    const send = (m) => w.chrome.runtime.sendMessage(m);
    await send({ type: "aiSaveKey", key: KEY });
    await send({ type: "aiSettings", on: true, recap: true });
    d.querySelector("[data-view=settings]").click();
    await sleep(150);
    d.querySelector("[data-view=spaces]").click();
    await sleep(150);
    const card = () => d.querySelector("#spaceList li.card");
    const btn = (t) => [...card().querySelectorAll("button")].find((b) => b.textContent === t);
    const refresh = async () => {
      for (let i = 0; i < 3; i++) {
        w.demo.open(`https://later.example.com/${Math.random()}`);
        await sleep(700);
      }
    };
    btn("What was I doing?").click();
    await waitFor(() => btn("Not now"), "the preview");
    btn("Not now").click();
    await sleep(100);
    await refresh();
    equal([w.demoAi.calls, !!btn("Accept and send")], [0, false]);

    await send({ type: "aiSettings", accept: "recap" });
    d.querySelector("[data-view=settings]").click();
    await sleep(150);
    d.querySelector("[data-view=spaces]").click();
    await sleep(150);
    btn("What was I doing?").click(); // hide
    w.demoAi.mode = "slow";
    btn("What was I doing?").click();
    await waitFor(() => btn("Cancel"), "Cancel");
    await sleep(100);
    btn("Cancel").click();
    await sleep(500);
    const calls = w.demoAi.calls;
    equal(calls, 1);
    await refresh();
    equal([w.demoAi.calls, card().querySelector(".detail").innerText.includes("Asking AI")], [calls, false]);
  } finally {
    frame.remove();
  }
});

test("AI22 a 400 that is not about the key is one request and says what Google said", async () => {
  const bad = bodyOf(400, `Request contains an invalid argument for model gemini-x. key=${KEY}`);
  const net = await client([bad, bad]);
  const err = await net.ask({ model: "gemini-x" });
  equal(net.requests.length, 1);
  ok(/route generateContent/.test(err.detail) && /model gemini-x/.test(err.detail) && /HTTP 400/.test(err.detail) && /INVALID_ARGUMENT/.test(err.detail) && /invalid argument/.test(err.detail));
  ok(!err.detail.includes(KEY) && err.detail.length <= 320);
  // the Settings line carries it
  const custom = { hasKey: async () => true, setKey: async () => {}, clearKey: async () => {}, probe: async () => { throw new AiError("Gemini could not process the request.", "other", "route generateContent, model m, HTTP 400, INVALID_ARGUMENT: bad"); } };
  const { call } = await boot([], { custom });
  ok((await call("aiTestKey")).detail.startsWith("route generateContent, model m, HTTP 400, INVALID_ARGUMENT: bad | stages:"));
});

test("AI23 masking hides keys and secret-looking pairs", () => {
  const out = mask(`Error AIzaSyABCDEFGHIJKLMNOP and sk-abc123 and token=short&key=x1 and https://a.b/?secret=zz ${"Q1".repeat(15)}`);
  ok(!/AIza|sk-abc|short|x1|zz|Q1Q1Q1/.test(out), out);
  equal(mask("plain words 404"), "plain words 404");
});

test("AI24 titles lose key=/token= pairs of any length and prefixed secrets", () => {
  const sent = payload(redact([
    { url: "https://ok.com/", title: "setup token=abc and key=1 done", t: 1 },
    { url: "https://ok.com/a", title: "use sk-proj-abcdefghijk now", t: 2 },
    { url: "https://ok.com/b", title: "Keyboard shortcuts: tips", t: 3 },
  ]));
  ok(!/token=|key=|sk-|abc|proj/.test(sent), sent);
  ok(sent.includes("Keyboard shortcuts: tips"));
});

test("AI25 raw JSON trace: valid first try, invalid then valid, and final failure", async () => {
  const keys = (t) => Object.keys(t).sort().join();
  let s = await boot([GOOD_SEARCH()]);
  let last = (await s.ask({ feature: "search", q: "docs" })).at(-1);
  equal([last.type, last.trace.source, last.trace.attempts.length, last.trace.attempts[0].verdict, last.trace.schema, last.trace.attempts[0].raw], ["done", "first try", 1, "valid", "search", GOOD_SEARCH()]);
  ok(last.trace.model && Number.isFinite(last.trace.totalMs));
  s = await boot(["not json", GOOD_SEARCH()]);
  last = (await s.ask({ feature: "search", q: "docs" })).at(-1);
  equal([last.trace.source, last.trace.attempts.length, last.trace.attempts[1].verdict], ["retry", 2, "valid"]);
  ok(/not valid JSON/.test(last.trace.attempts[0].verdict) && last.trace.attempts[0].raw === "not json");
  s = await boot(["nope", "still nope"]);
  last = (await s.ask({ feature: "search", q: "docs" })).at(-1);
  equal([last.type, last.trace.source, last.trace.attempts.length], ["error", "normal answer (AI failed)", 2]);
  const text = JSON.stringify(last.trace);
  ok(!text.includes(KEY) && !text.includes("docs.example.com") && !text.includes("Question:"));
  equal((await s.call("aiStatus")).log.every((e) => !("trace" in e) && !("attempts" in e)), true);
});

/** A raw SSE body as sent, in small pieces; `hang` leaves the stream open and silent at the end. */
const rawSse = (text, { size = 5, hang = false } = {}) => {
  const chunks = [];
  for (let i = 0; i < text.length; i += size) chunks.push(new TextEncoder().encode(text.slice(i, i + size)));
  return { ok: true, status: 200, body: { getReader: () => ({ cancel: async () => { chunks.length = 0; hang = false; }, read: async () => {
    if (chunks.length) return { value: chunks.shift(), done: false };
    if (hang) return new Promise(() => {});
    return { value: undefined, done: true };
  } }) } };
};
const delta = (t) => JSON.stringify({ candidates: [{ content: { parts: [{ text: t }] } }] });

test("AI26 the stream reader copes with CRLF, no space, no trailing blank line, no completion, odd names", async () => {
  const variants = {
    crlf: `event: step.delta\r\ndata: ${delta("{")}\r\n\r\nevent: step.delta\r\ndata: ${delta("}")}\r\n\r\n`,
    nospace: `data:${delta("{")}\n\ndata:${delta("}")}\n\n`,
    notrail: `data: ${delta("{")}\n\ndata: ${delta("}")}`,
    done: `data: ${delta("{")}\n\ndata: ${delta("}")}\n\ndata: [DONE]\n\n`,
    multiline: `data: {"candidates": [{"content":\ndata: {"parts": [{"text": "{}"}]}}]}\n\n`,
    named: `event: message\ndata: ${delta("{}")}\n\n`,
    cr: `data: ${delta("{")}\r\r data: x\r\rdata: ${delta("}")}\r\r`,
  };
  for (const [name, body] of Object.entries(variants)) {
    const net = await client([rawSse(body)]);
    const r = await net.ask();
    equal(r.text, "{}", name);
  }
  const two = await client([rawSse(variants.crlf, { size: 1 })]);
  const got = [];
  equal((await two.ask({ onDelta: (t) => got.push(t) })).text, "{}");
  equal(got, ["{", "}"]);
});

test("AI27 a stream that never ends or never says anything times out with the facts", async () => {
  const net = await client([rawSse(`data: ${JSON.stringify({ responseId: "r1" })}\n\n`, { hang: true })]);
  const control = new AbortController();
  setTimeout(() => control.abort(), 60);
  const err = await net.ask({ signal: control.signal });
  equal(err.name, "AbortError");
  ok(/generateContent/.test(err.detail) && /1 events/.test(err.detail) && /did not end/.test(err.detail), err.detail);
  // a stream that ends with no text is an error that names what it saw
  const empty = await (await client([rawSse(`data: ${JSON.stringify({ event_type: "weird.event", note: "x".repeat(300) })}\n\n`)])).ask();
  equal(empty.kind, "empty");
  ok(/weird.event/.test(empty.detail) && /ended/.test(empty.detail), empty.detail);
  // and a fetch that never answers at all
  const hang = createGemini(memoryStorage(), () => new Promise(() => {}));
  await hang.setKey(KEY);
  const c2 = new AbortController();
  setTimeout(() => c2.abort(), 40);
  const e2 = await hang.stream({ model: "m", prompt: "p", schema: {}, signal: c2.signal, onDelta() {} }).catch((e) => e);
  equal(e2.name, "AbortError");
});

test("AI28 Test key is one non-streaming call, never hangs, and reads text in every reply shape", async () => {
  const bodies = [];
  const reply = (json, status = 200) => ({ ok: status < 300, status, json: async () => json, text: async () => JSON.stringify(json) });
  for (const json of [{ candidates: [{ content: { parts: [{ text: "ok" }] } }] }, {}]) {
    const g = createGemini(memoryStorage(), async (url, init) => (bodies.push([url, JSON.parse(init.body)]), reply(json)));
    await g.setKey(KEY);
    const r = await g.probe({ model: "m" });
    equal([r.http, r.route], [200, "generateContent (no stream)"]);
  }
  ok(bodies.every(([url, b]) => !url.includes("alt=sse") && !("stream" in b) && !JSON.stringify(b).includes("example")));
  // 402 stops at once
  const g3 = createGemini(memoryStorage(), async () => bodyOf(402, "Your prepayment credits are depleted."));
  await g3.setKey(KEY);
  equal((await g3.probe({ model: "m" }).catch((e) => e)).kind, "billing");
  // a probe that never answers ends as a timeout outcome within the limit, with a plain message
  const hang = createGemini(memoryStorage(), () => new Promise(() => {}));
  await hang.setKey(KEY);
  const { call } = await boot([], { custom: hang, waits: { test: 50 } });
  const r = await call("aiTestKey");
  equal(r.outcome, "timeout");
  ok(/did not answer/.test(r.message) && r.detail);
});

// Shapes copied from live responses (the user's probe run for gemini-3.8-flash).
const REAL_CHUNK = { candidates: [{ content: { parts: [{ text: "{\"answer\":\"hi\"" }], role: "model" }, index: 0 }], usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 1, totalTokenCount: 93, thoughtsTokenCount: 84, serviceTier: "standard" }, modelVersion: "gemini-3.8-flash", responseId: "r1" };
const REAL_TAIL = { candidates: [{ content: { parts: [{ text: ",\"confidence\":\"low\"}" }], role: "model" }, finishReason: "STOP", index: 0 }], usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 9, thoughtsTokenCount: 84 } };
const REAL_SIGNATURE = { candidates: [{ content: { parts: [{ text: "", thoughtSignature: "AAAA".repeat(30) }], role: "model" }, index: 0 }] };
const plainSse = (...chunks) => rawSse(chunks.map((c) => `data: ${JSON.stringify(c)}\r\n\r\n`).join(""), { size: 11 });
const busyBody = () => ({ ok: false, status: 503, text: async () => JSON.stringify({ error: { message: "gemini-3.8-flash is currently experiencing high demand, spikes in demand are usually temporary. Please try again later.", code: "service_unavailable" } }) });
const live = async (replies) => {
  const requests = [];
  const g = realCreate(memoryStorage(), async (url, init) => (requests.push({ url, init }), replies.shift()), { backoffMs: 1 });
  await g.setKey(KEY);
  return { g, requests };
};

test("AI29 generateContent is the main route and reads the real stream shape", async () => {
  const { g, requests } = await live([plainSse(REAL_CHUNK, REAL_SIGNATURE, REAL_TAIL, REAL_SIGNATURE)]);
  const got = [];
  const r = await g.stream({ model: "gemini-3.8-flash", prompt: "p", schema: { type: "object", additionalProperties: false, properties: { answer: { type: "string" } } }, onDelta: (t) => got.push(t) });
  equal(r.text, '{"answer":"hi","confidence":"low"}');
  equal(got.length, 2); // the empty signature-only chunks add nothing
  equal(r.usage, { in: 8, out: 93 }); // thinking tokens count as output
  equal(requests.length, 1);
  ok(requests[0].url.includes(":streamGenerateContent?alt=sse") && !("Api-Revision" in requests[0].init.headers) && requests[0].init.headers["x-goog-api-key"] === KEY);
  const body = JSON.parse(requests[0].init.body);
  equal([body.generationConfig.responseMimeType, "additionalProperties" in body.generationConfig.responseSchema], ["application/json", false]);
  ok(!JSON.stringify(body).includes("response_format") && !("stream" in body));
});

test("AI30 an error chunk, a blocked prompt and a blocked finish are explicit errors", async () => {
  let { g } = await live([plainSse(REAL_CHUNK, { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "x" } })]);
  equal((await g.stream({ model: "m", prompt: "p", schema: {}, onDelta() {} }).catch((e) => e)).kind, "quota");
  ({ g } = await live([plainSse({ promptFeedback: { blockReason: "SAFETY" } })]));
  equal((await g.stream({ model: "m", prompt: "p", schema: {}, onDelta() {} }).catch((e) => e)).kind, "blocked");
  ({ g } = await live([plainSse({ candidates: [{ finishReason: "SAFETY", content: { parts: [{ text: "" }] } }] })]));
  equal((await g.stream({ model: "m", prompt: "p", schema: {}, onDelta() {} }).catch((e) => e)).kind, "blocked");
});

test("AI31 a busy answer (503, high demand) retries once after a pause, then says busy; the budget stays at 2", async () => {
  let { g, requests } = await live([busyBody(), plainSse(REAL_CHUNK, REAL_TAIL)]);
  equal((await g.stream({ model: "m", prompt: "p", schema: {}, onDelta() {} })).text, '{"answer":"hi","confidence":"low"}');
  equal(requests.length, 2);
  ({ g, requests } = await live([busyBody(), busyBody(), busyBody()]));
  const err = await g.stream({ model: "m", prompt: "p", schema: {}, onDelta() {} }).catch((e) => e);
  equal([err.kind, requests.length], ["busy", 2]);
  ok(/busy right now/.test(err.message) && /HTTP 503/.test(err.detail) && /high demand/.test(err.detail));
  // an ask that already used one request on a validation retry gets no automatic busy retry
  ({ g, requests } = await live([busyBody(), busyBody()]));
  const spent = await g.stream({ model: "m", prompt: "p", schema: {}, onDelta() {}, budget: { left: 1 } }).catch((e) => e);
  equal([spent.kind, requests.length], ["busy", 1]);
  ({ g, requests } = await live([{ ok: false, status: 500, text: async () => "{}" }, { ok: false, status: 500, text: async () => "{}" }]));
  equal((await g.stream({ model: "m", prompt: "p", schema: {}, onDelta() {} }).catch((e) => e)).kind, "busy");
});

test("AI32 Test key uses the real non-streaming shape on generateContent and reports busy", async () => {
  const real = { candidates: [{ content: { parts: [{ text: "ok", thoughtSignature: "AAAA".repeat(30) }], role: "model" } }], usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 1 } };
  let { g, requests } = await live([{ ok: true, status: 200, json: async () => real }]);
  const r = await g.probe({ model: "gemini-3.8-flash" });
  equal([r.http, r.route, r.text, requests.length], [200, "generateContent (no stream)", "ok", 1]);
  ok(requests[0].url.endsWith("gemini-3.8-flash:generateContent") && !("stream" in JSON.parse(requests[0].init.body)));
  ({ g } = await live([busyBody(), busyBody()]));
  const { call } = await boot([], { custom: g });
  const out = await call("aiTestKey");
  equal(out.outcome, "busy");
  ok(/busy right now/.test(out.message) && /HTTP 503/.test(out.detail));
});

test("AI33 overloaded and high-demand answers are busy (and retried); only a real 404 means the model is missing", async () => {
  const overloaded = { ok: false, status: 503, text: async () => JSON.stringify({ error: { code: 503, status: "UNAVAILABLE", message: "The model is overloaded. Please try again later." } }) };
  const cases = [
    [overloaded, "busy", 2],
    [busyBody(), "busy", 2],
    [bodyOf(404, "models/zzz is not found for API version v1beta, or is not supported for generateContent.", "NOT_FOUND"), "model", 1],
  ];
  for (const [reply, kind, n] of cases) {
    const { g, requests } = await live([reply, reply]);
    const err = await g.stream({ model: "m", prompt: "p", schema: {}, onDelta() {} }).catch((e) => e);
    equal([err.kind, requests.length], [kind, n], kind);
  }
});

test("AI34 the real wiring (createApp with createGemini and a fake fetch) answers Test key end to end, with a stage trace", async () => {
  const f = fakeChrome();
  const storage = memoryStorage();
  const gemini = realCreate(storage, async () => ({ ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }) }), { backoffMs: 1 });
  const app = createApp(f.chrome, memoryDb(), { now: () => Date.now(), ai: gemini });
  await app.handle({ type: "aiSaveKey", key: KEY });
  await app.handle({ type: "aiSettings", on: true });
  const r = (await app.handle({ type: "aiTestKey", sentAt: Date.now() - 5 })).data;
  equal(r.outcome, "accepted");
  for (const stage of ["panel sent the message", "worker received the message", "key read from storage", "fetch started /models/gemini-3.1-flash-lite:generateContent", "response headers HTTP 200", "response body read"]) ok(r.detail.includes(stage), stage);
  ok(!r.detail.includes(KEY));
  // a fetch that never answers names the last stage reached
  const hung = createApp(f.chrome, memoryDb(), { now: () => Date.now(), ai: realCreate(storage, () => new Promise(() => {}), { backoffMs: 1 }), aiWaits: { test: 40 } });
  await hung.handle({ type: "aiSettings", on: true });
  const h = (await hung.handle({ type: "aiTestKey" })).data;
  equal(h.outcome, "timeout");
  ok(/last stage: fetch started/.test(h.detail), h.detail);
});

test("AI35 model choice: only the listed models; a saved custom id falls back to the default; waits depend on the model", async () => {
  const { call, db } = await boot([]);
  equal((await call("aiStatus")).model, "gemini-3.1-flash-lite");
  equal((await call("aiSettings", { model: "gemini-flash-latest" })).model, "gemini-flash-latest");
  for (const bad of ["my-custom.model-1", "", "x/../y"]) {
    const r = await new Promise((done) => call("aiSettings", { model: bad }).then(() => done("accepted"), (e) => done(e.message)));
    ok(r !== "accepted", bad);
  }
  // a custom id saved by an older version
  await db.commit([{ store: "meta", put: { ...(await db.get("meta", "aiSettings")), model: "my-custom.model-1" } }]);
  equal((await call("aiStatus")).model, "gemini-3.1-flash-lite");
  const first = (id) => AI.models.find((m) => m.id === id)?.firstMs ?? AI.customFirstMs;
  equal([first("gemini-3.1-flash-lite"), first("gemini-flash-latest")], [30_000, 75_000]);
  ok(AI.models.every((m) => "price" in m));
  equal(AI.models.map((m) => m.id), ["gemini-3.1-flash-lite", "gemini-flash-latest", "gemini-3.8-flash", "gemini-3.1-pro-preview"]);
});

test("AI36 Test key says when a model is slow today, and quota/unavailable-for-new-keys say what to do", async () => {
  let t = 0;
  const slow = { hasKey: async () => true, setKey: async () => {}, clearKey: async () => {}, probe: async () => ({ route: "r", http: 200 }) };
  const { call } = await boot([], { custom: slow });
  // clock advances 20 s per reading in this app
  const app = createApp(fakeChrome().chrome, memoryDb(), { now: () => Date.now(), ai: slow, clock: () => (t += 20_000) });
  const r = (await app.handle({ type: "aiTestKey" })).data;
  equal(r.outcome, "accepted");
  ok(r.slow && /this model is slow today/.test(r.message), r.message);
  const fast = (await call("aiTestKey")).message;
  ok(/^Key accepted\. /.test(fast) && !/slow/.test(fast), fast);
  const q = realCreate(memoryStorage(), async () => bodyOf(429, "quota", "RESOURCE_EXHAUSTED"), { backoffMs: 1 });
  await q.setKey(KEY);
  const quota = await (await boot([], { custom: q })).call("aiTestKey");
  equal([quota.outcome, quota.message], ["quota", "No free quota for this model on your key (try Flash-Lite or add billing)."]);
  const gone = realCreate(memoryStorage(), async () => bodyOf(404, "models/gemini-2.5-flash is no longer available to new users.", "NOT_FOUND"), { backoffMs: 1 });
  await gone.setKey(KEY);
  const m = await (await boot([], { custom: gone })).call("aiTestKey");
  equal([m.outcome, m.message], ["model", "This model isn't available for new keys. Pick another."]);
});

test("AI41 runValidated: validates every reply, retries once with the exact error, never exceeds the budget", async () => {
  const schema = { type: "object", properties: { n: { type: "integer" } }, required: ["n"], additionalProperties: false };
  const validate = (v) => (v.n > 3 ? "reply.n must be at most 3" : "");
  const stream = (replies) => ({ prompts: [], stream: async function ({ prompt, onDelta, budget }) { budget.left--; this.prompts.push(prompt); const text = replies.shift(); onDelta(text); return { text, usage: { in: 10, out: 5 } }; } });
  let c = stream(['{"n":9}', '{"n":2}']);
  let r = await runValidated(c, { model: "m", prompt: "P", schema, validate });
  equal([r.valid, r.firstTryValid, r.retried, r.tokens], [true, false, true, { in: 20, out: 10 }]);
  ok(c.prompts[1].includes("Your previous reply was rejected: reply.n must be at most 3"));
  c = stream(['{"n":1}']);
  r = await runValidated(c, { model: "m", prompt: "P", schema, validate });
  equal([r.valid, r.firstTryValid, r.retried], [true, true, false]);
  r = await runValidated(stream(["nope", '{"n":1}']), { model: "m", prompt: "P", schema, validate }, { budget: { left: 1 } });
  equal([r.valid, r.attempts.length], [false, 1]);
  r = await runValidated(stream(['{"n":9}', "again"]), { model: "m", prompt: "P", schema, validate });
  equal([r.valid, r.attempts.length], [false, 2]);
});

test("AI43 the recap card has Show JSON with one line of retry evidence, for good and failed replies", async () => {
  const frame = Object.assign(document.createElement("iframe"), { src: "demo.html" });
  frame.style.cssText = "width:380px;height:600px";
  document.body.append(frame);
  try {
    const w = await waitFor(() => frame.contentWindow?.demoAi && frame.contentDocument.querySelector("#spaceList li.card") && frame.contentWindow);
    const d = frame.contentDocument;
    const send = (m) => w.chrome.runtime.sendMessage(m);
    await send({ type: "aiSaveKey", key: KEY });
    await send({ type: "aiSettings", on: true, recap: true, accept: "recap" });
    d.querySelector("[data-view=settings]").click();
    await sleep(150);
    d.querySelector("[data-view=spaces]").click();
    await sleep(150);
    const card = () => d.querySelector("#spaceList li.card");
    const btn = (t) => [...card().querySelectorAll("button")].find((b) => b.textContent === t);
    btn("What was I doing?").click();
    await waitFor(() => btn("Show JSON"), "Show JSON");
    const pre = () => card().querySelector("pre.raw");
    equal([pre().hidden, card().innerText.includes("Valid on first try"), card().querySelectorAll("pre.raw").length], [true, true, 1]);
    ok(![...card().querySelectorAll("button")].some((b) => /raw JSON/.test(b.textContent)));
    btn("Show JSON").click();
    equal(pre().hidden, false);
    const shown = JSON.parse(pre().textContent);
    equal(Object.keys(shown), ["summary", "observed", "inferred", "lastPage"]);
    ok(/\n  "summary"/.test(pre().textContent) && !/ms|tokens|model/i.test(card().querySelector("pre.raw").parentElement.querySelector("small").textContent));
    // a model that never gives valid JSON
    w.demoAi.mode = "bad";
    btn("What was I doing?").click(); // hide
    btn("What was I doing?").click(); // show again, asks again
    await waitFor(() => card().innerText.includes("Still invalid after retry → showing the normal recap"), "the failure line", 6000);
    btn("Show JSON").click();
    ok(pre().textContent.startsWith("Invalid reply (not used):"));
    ok(card().innerText.includes("Retry"));
  } finally {
    frame.remove();
  }
});

test("AI44 Test mode damages only the first reply once, then switches itself off", async () => {
  let s = await boot([GOOD_SEARCH(), GOOD_SEARCH(), GOOD_SEARCH()]);
  equal((await s.call("aiStatus")).breakNext, false);
  await s.call("aiSettings", { breakNext: true });
  const stopped = (await s.ask({ feature: "search", q: "docs" })).at(-1);
  equal([stopped.type, s.ai.calls.length, stopped.trace.attempts.length, stopped.trace.attempts[0].damaged], ["paused", 1, 1, true]); // stops and waits
  ok(/confidence/.test(stopped.error) && stopped.raw.includes("very high"));
  equal((await s.call("aiStatus")).breakNext, false);
  equal(s.ai.calls.length, 1); // nothing more is sent until the user asks
  const last = (await s.ask({ feature: "search", q: "docs", retryError: stopped.error, priorRaw: stopped.raw })).at(-1);
  equal([last.type, last.trace.source, s.ai.calls.length, last.trace.attempts[0].damaged, last.trace.attempts[1].damaged], ["done", "retry", 2, true, undefined]);
  ok(/confidence/.test(last.trace.attempts[0].verdict) && last.trace.attempts[0].raw.includes("very high") && last.trace.attempts[1].raw === GOOD_SEARCH());
  ok(s.ai.calls[1].prompt.includes(`Your previous reply was rejected: ${last.trace.attempts[0].verdict}`));
  const st = await s.call("aiStatus");
  equal([st.breakNext, st.log[0].testMode], [false, true]);
  equal(st.log.length, 2); // the stopped first attempt and the resumed retry are both logged
  const normal = (await s.ask({ feature: "search", q: "docs" })).at(-1);
  equal([normal.type, s.ai.calls.length], ["done", 3]); // Test mode is off again: one call, no pause
});

test("AI45 Test mode for a recap, Test key unaffected, and cancel or failure also switch it off", async () => {
  const recap = JSON.stringify({ summary: "s", observed: ["a"], inferred: [], lastPage: { id: "e1", title: "t" } });
  let s = await boot([recap, recap]);
  await s.call("aiSettings", { breakNext: true });
  const ws = (await s.call("createWorkspace", { name: "W", keys: (await s.call("overview")).open.map((x) => x.key) }));
  const id = (await s.call("overview")).workspaces[0].id;
  equal((await s.call("aiTestKey")).outcome, "accepted");
  equal((await s.call("aiStatus")).breakNext, true); // Test key did not use it up
  const stopped = (await s.ask({ feature: "recap", id })).at(-1);
  equal([stopped.type, /observed/.test(stopped.error), s.ai.calls.length], ["paused", true, 1]);
  const last = (await s.ask({ feature: "recap", id, retryError: stopped.error, priorRaw: stopped.raw })).at(-1);
  equal([last.type, last.trace.attempts[0].damaged, /observed/.test(last.trace.attempts[0].verdict), s.ai.calls.length], ["done", true, true, 2]);
  ok(s.ai.calls[1].prompt.includes(`Your previous reply was rejected: ${stopped.error}`));
  equal((await s.call("aiStatus")).breakNext, false);
  // cancelled
  const wait = ({ signal }) => new Promise((_, no) => signal.addEventListener("abort", () => no(new DOMException("Aborted", "AbortError"))));
  s = await boot([wait]);
  await s.call("aiSettings", { breakNext: true });
  const control = new AbortController();
  const pending = s.ask({ feature: "search", q: "x" }, control.signal);
  setTimeout(() => control.abort(), 20);
  equal((await pending).at(-1).type, "cancelled");
  equal((await s.call("aiStatus")).breakNext, false);
  // a call that fails
  s = await boot([() => { throw new UserError("Gemini is busy right now. Try again in a moment."); }]);
  await s.call("aiSettings", { breakNext: true });
  equal((await s.ask({ feature: "search", q: "x" })).at(-1).type, "error");
  equal((await s.call("aiStatus")).breakNext, false);
  // switching AI off also clears it
  await s.call("aiSettings", { breakNext: true });
  equal((await s.call("aiSettings", { on: false })).breakNext, false);
});

test("AI46 the recap card says the first reply was damaged on purpose", async () => {
  const frame = Object.assign(document.createElement("iframe"), { src: "demo.html" });
  frame.style.cssText = "width:330px;height:600px";
  document.body.append(frame);
  try {
    const w = await waitFor(() => frame.contentWindow?.demoAi && frame.contentDocument.querySelector("#spaceList li.card") && frame.contentWindow);
    const d = frame.contentDocument;
    const send = (m) => w.chrome.runtime.sendMessage(m);
    await send({ type: "aiSaveKey", key: KEY });
    await send({ type: "aiSettings", on: true, recap: true, accept: "recap", breakNext: true });
    d.querySelector("[data-view=settings]").click();
    await sleep(150);
    equal(d.querySelector("#aiBreak").checked, true);
    d.querySelector("[data-view=spaces]").click();
    await sleep(150);
    const card = () => d.querySelector("#spaceList li.card");
    [...card().querySelectorAll("button")].find((b) => b.textContent === "What was I doing?").click();
    await waitFor(() => card().innerText.includes("Invalid (damaged on purpose by Test mode): reply.observed"), "the stopped card", 6000);
    equal([w.demoAi.calls, d.querySelector("#aiBreak").checked], [1, false]);
    ok(!card().innerText.includes("retried once with the error → valid"));
    // live refreshes leave the stopped card alone and send nothing
    for (let i = 0; i < 2; i++) {
      w.demo.open(`https://later.example.com/${i}`);
      await sleep(700);
    }
    equal(w.demoAi.calls, 1);
    ok(card().innerText.includes("Retry once with this error"));
    [...card().querySelectorAll("button")].find((b) => b.textContent === "Retry once with this error").click();
    await waitFor(() => card().innerText.includes("Invalid: reply.observed"), "the evidence line", 6000);
    ok(card().innerText.includes("→ retried once with the error → valid") && !card().innerText.includes("Retry once with this error"));
    equal(w.demoAi.calls, 2);
    [...card().querySelectorAll("button")].find((b) => b.textContent === "Show JSON").click();
    ok(Array.isArray(JSON.parse(card().querySelector("pre.raw").textContent).observed));
  } finally {
    frame.remove();
  }
});
