import { drawTimeline, colorFor } from "./visuals.js";
import { mask } from "../core/errors.js";
import { AI } from "../core/aiconfig.js";
import { TASKS } from "../core/benchmark/tasks.js";
import { HEADERS } from "../core/benchmark/metrics.js";

const $ = (s) => document.querySelector(s);
let data = null;
let frames = [];
let frameSpans = [];
let ai = { on: false, search: false, recap: false, hasKey: false, accepted: {}, models: [], log: [] };
const SILENCE_MS = 60_000; // no message at all, not even a ping, for this long
const aiRuns = new Map();
/**
 * For a space recap: "Show JSON" reveals the last reply only (pretty-printed, via textContent) and ONE line
 * saying how validation went. A reply that failed is shown as such, never silently dropped.
 */
function recapJson(t, ok) {
  const last = t?.attempts?.at(-1);
  if (!last) return document.createDocumentFragment();
  let body = last.raw;
  try {
    body = JSON.stringify(JSON.parse(last.raw), null, 2);
  } catch {}
  const first = t.attempts[0];
  const line = ok
    ? first.verdict === "valid" ? "Valid on first try" : `Invalid: ${first.verdict} → retried once with the error → valid`
    : "Still invalid after retry → showing the normal recap";
  const pre = el("pre", "");
  pre.textContent = ok ? body : `Invalid reply (not used):\n${body}`;
  pre.className = "raw";
  pre.hidden = true;
  const b = button("Show JSON", () => {
    pre.hidden = !pre.hidden;
    b.textContent = pre.hidden ? "Show JSON" : "Hide JSON";
  });
  const box = document.createElement("div");
  box.append(b, " ", el("small", line), pre);
  return box;
}

/** A hidden, plain-text box with the raw model reply per attempt and how it was judged. */
function rawBox(t) {
  if (!t) return document.createDocumentFragment();
  const lines = [`schema: ${t.schema}`, `model: ${t.model}`, `result: ${t.source}`, `first token: ${t.ttftMs ?? "?"} ms, total: ${t.totalMs} ms`, `tokens: ${t.tokensIn ?? "?"} in, ${t.tokensOut ?? "?"} out`];
  t.attempts.forEach((a, i) => lines.push("", `--- attempt ${i + 1}${a.damaged ? " (damaged on purpose by Test mode)" : ""}: ${a.verdict === "valid" ? "valid" : "rejected: " + a.verdict}`, a.raw));
  if (!t.attempts.length) lines.push("", "(no reply was received)");
  const pre = el("pre", "");
  pre.textContent = lines.join("\n");
  pre.className = "raw";
  pre.hidden = true;
  const b = button("Show raw JSON", () => {
    pre.hidden = !pre.hidden;
    b.textContent = pre.hidden ? "Show raw JSON" : "Hide raw JSON";
  });
  const box = document.createElement("div");
  box.append(b, pre);
  return box;
} // what is running: "search" or a space id
let timer = null;
const player = $("#player"); // moved to wherever Replay was clicked
// Looked up inside the player itself: while it is moving between cards it is not in the page.
const inPlayer = (selector) => player.querySelector(selector);
let replayAt = null; // a workspace id, or null for "Replay everything"
let view = "spaces";

const status = (text) => ($("#status").textContent = text);
const when = (t) => new Date(t).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

/** A message written for the user. Anything else that goes wrong is shown in plain words. */
class Notice extends Error {}
const FALLBACK = "Something went wrong. Please try again.";
async function send(message) {
  const reply = await chrome.runtime.sendMessage(message);
  if (!reply?.ok) throw new Notice(reply?.error ?? FALLBACK);
  return reply.data;
}
const run = (fn) => async (event) => {
  event?.preventDefault?.();
  try {
    await fn(event);
  } catch (err) {
    if (!(err instanceof Notice)) console.error("CHRONOS:", mask(err?.stack ?? err));
    status(err instanceof Notice ? err.message : FALLBACK);
  }
};

// Page titles are untrusted text: textContent only, never innerHTML.
function el(tag, text, props) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return Object.assign(node, props);
}
const button = (text, fn) => {
  const b = el("button", text, { type: "button" });
  b.addEventListener("click", run(fn));
  return b;
};
const list = (title, items) => {
  const box = el("div");
  box.append(el("b", `${title} (${items.length})`), ...items.map((i) => el("small", i)));
  return box;
};
const card = (seed) => {
  const li = el("li", undefined, { className: "card" });
  if (seed) li.style.setProperty("--c", colorFor(seed));
  return li;
};
const RANGES = ["hour", "today", "all"];
let range = "hour";
const windowStart = (name) =>
  name === "hour" ? data.until - 3600_000 : name === "today" ? new Date(data.until).setHours(0, 0, 0, 0) : 0;
// One start for the chart, the slider and clicking on the chart. A chosen time is never left outside.
const rangeFrom = () => Math.max(data.range.from, Math.min(windowStart(range), chosen ?? Infinity));
function showRange(name) {
  range = name;
  for (const b of document.querySelectorAll("#ranges button")) b.setAttribute("aria-pressed", String(b.dataset.range === range));
}
const aiReady = (feature) => ai.on && ai[feature] && ai.hasKey;
const detailOf = (id) => document.querySelector(`#spaceList li[data-id="${CSS.escape(id)}"] .detail`);

/** Talk to the service worker over a port, so an answer can arrive piece by piece. */
function openPort(request, on) {
  const port = chrome.runtime.connect({ name: "chronos-ai" });
  let open = true;
  let watchdog = null;
  const close = () => {
    open = false;
    clearTimeout(watchdog);
    try {
      port.disconnect();
    } catch {}
  };
  // The worker pings while it waits. Silence for this long, or a dropped port, means the link broke.
  const interrupted = () => {
    if (!open) return;
    close();
    on.error?.({ type: "error", message: "The AI connection was interrupted.", retry: true });
  };
  const listen = () => {
    clearTimeout(watchdog);
    watchdog = setTimeout(interrupted, SILENCE_MS);
  };
  port.onMessage.addListener((m) => {
    listen();
    on[m.type]?.(m);
    if (m.type === "done" || m.type === "error" || m.type === "cancelled" || m.type === "paused") close();
  });
  port.onDisconnect.addListener(interrupted);
  listen();
  port.postMessage(request);
  return { cancel: () => open && port.postMessage({ type: "abort" }) };
}

/** The exact text that would be sent, with a way to accept it. */
async function previewBlock(request, proceed, skip) {
  const p = await send({ type: "aiPreview", ...request });
  const box = el("div", undefined, { className: "ai" });
  box.append(
    el("b", `What will be sent (${p.count} pages)`),
    el("pre", p.paused ? "Recording is paused, so nothing would be sent." : p.text)
  );
  if (!p.paused) {
    box.append(
      button("Accept and send", async () => {
        await send({ type: "aiSettings", accept: request.feature });
        ai.accepted[request.feature] = true;
        await proceed();
      })
    );
  }
  if (skip) box.append(button("Not now", skip));
  return box;
}

const bullets = (items) => {
  const ul = el("ul");
  ul.append(...items.map((t) => el("li", t)));
  return ul;
};
const plainRecap = (r) => [el("b", r.lastAt ? `From ${when(r.from)} to ${when(r.lastAt)}` : ""), ...r.lines.map((l) => el("div", l))];
const aiRecapView = (r) => [
  el("p", r.summary),
  el("b", "What I saw"),
  bullets(r.observed),
  el("b", "My guesses (not seen)"),
  bullets(r.inferred),
  el("small", `Last page: ${r.lastPage.title} (${r.lastPage.host})`),
];

/** Smart recap for one space. Shows the summary as it arrives; on failure, the normal recap stays. */
async function aiRecap(id, r, resume) {
  const put = (...nodes) => {
    const d = detailOf(id);
    if (d) {
      d.parentElement.dataset.ai = "1";
      d.replaceChildren(...nodes);
    }
  };
  const plain = () => {
    detailOf(id)?.parentElement.removeAttribute("data-ai");
    detailOf(id)?.replaceChildren(...plainRecap(r));
  };
  if (!ai.accepted.recap) return put(await previewBlock({ feature: "recap", id }, () => aiRecap(id, r), plain));
  const note = el("small", "Asking AI…");
  const summary = el("p");
  put(note, summary, button("Cancel", () => aiRuns.get(id)?.cancel()));
  aiRuns.set(id, openPort({ type: "run", feature: "recap", id, ...resume }, {
    start: (m) => {
      ai.breakNext = false; // Test mode switches itself off once a call starts
      $("#aiBreak").checked = false;
      note.textContent = `Asking AI about ${m.count} visits…`;
    },
    delta: (m) => (summary.textContent = m.text),
    retry: () => {
      summary.textContent = "";
      note.textContent = "Checking the answer again…";
    },
    done: (m) => put(...aiRecapView(m.result), recapJson(m.trace, true)),
    cancelled: plain,
    paused: (m) => put(...pausedView(m, () => aiRecap(id, r, { retryError: m.error, priorRaw: m.raw }))),
    error: (m) => put(el("p", m.message), ...(m.detail ? [el("small", m.detail)] : []), ...(m.retry ? [button("Retry", () => aiRecap(id, r))] : []), el("small", "Showing the normal recap instead."), recapJson(m.trace, false), ...plainRecap(r)),
  }));
}

const ticked = () => [...document.querySelectorAll("#openTabs input:checked")].map((c) => c.value);

const report = (r) =>
  status(`Opened ${r.tabs} ${r.tabs === 1 ? "tab" : "tabs"}.` + (r.failed.length ? ` Could not open: ${r.failed.join(", ")}` : ""));

/** Send a change, redraw, then say what happened. */
async function act(message, done) {
  const result = await send(message);
  await refresh();
  if (typeof done === "function") done(result);
  else if (done) status(done);
}

function spaceCard(ws, old) {
  const li = card(ws.id);
  li.dataset.id = ws.id;
  const detail = el("div", undefined, { className: "detail" });
  const title = el("strong", ws.name);
  // Armed for a few seconds only. The deadline survives the card being redrawn.
  const arm = (until = Date.now() + 4000) => {
    li.dataset.armed = until;
    del.textContent = "Click again to delete";
    setTimeout(() => {
      delete li.dataset.armed;
      del.textContent = "Delete";
    }, until - Date.now());
  };
  const del = button("Delete", async () => {
    if (!li.dataset.armed) return arm();
    await act({ type: "remove", id: ws.id }, "Deleted. You can undo for 10 minutes.");
  });
  del.className = "danger";
  const restore = button("Restore", () => act({ type: "restoreWorkspace", id: ws.id }, report));
  restore.className = "primary";
  // Showing or refreshing the normal recap never starts AI. Only a click on the button does.
  const showPlain = async () => {
    const r = await send({ type: "recap", id: ws.id });
    if (li.dataset.open !== "recap" || li.dataset.ai) return;
    detail.replaceChildren(...plainRecap(r));
    return r;
  };
  const recap = async () => {
    li.dataset.open = "recap";
    const r = await showPlain();
    if (r && aiReady("recap")) await aiRecap(ws.id, r);
  };
  const tabList = () => {
    li.dataset.open = "tabs";
    detail.replaceChildren(
      ...ws.tabs.map((t) => {
        const row = el("div");
        row.append(button("Remove", () => act({ type: "removeTab", id: ws.id, key: t.key })), el("span", t.title || t.url));
        return row;
      })
    );
  };
  const hide = () => {
    delete li.dataset.open;
    delete li.dataset.ai;
    aiRuns.get(ws.id)?.cancel();
    detail.replaceChildren();
  };
  const toggle = (name, open) => () => (li.dataset.open === name ? hide() : open());
  li.append(
    title,
    el("small", `${ws.tabs.length} tabs · last used ${when(ws.lastUsedAt)}`),
    restore,
    button("What was I doing?", toggle("recap", recap)),
    button("Replay", () => startReplay(ws.id)),
    button("Tabs", toggle("tabs", tabList)),
    button("Add ticked", () => act({ type: "addTabs", id: ws.id, keys: ticked() }, "Added.")),
    button("Rename", () => {
      const form = el("form");
      const input = el("input", undefined, { value: ws.name, maxLength: 80, ariaLabel: "New name" });
      form.append(input, el("button", "OK"));
      form.addEventListener("submit", run(async () => {
        await send({ type: "rename", id: ws.id, name: input.value });
        form.remove();
        await refresh();
      }));
      title.replaceChildren(form);
      input.select();
    }),
    del,
    detail
  );
  // Carry over what was open, armed or half typed.
  if (old) {
    const form = old.querySelector("strong form");
    if (form) title.replaceChildren(form);
    if (old.dataset.armed) arm(Number(old.dataset.armed));
    if (old.dataset.open === "tabs") tabList();
    if (old.dataset.open === "recap") {
      li.dataset.open = "recap";
      detail.replaceChildren(...old.querySelector(".detail").childNodes);
      if (old.dataset.ai) li.dataset.ai = "1"; // an AI answer, or one on its way, is left alone
      else run(showPlain)();
    }
  }
  return li;
}

const comparison = (d) => [list("Opened since", d.added), list("Missing now", d.removed), list("Moved", d.moved)];

function pointCard(cp) {
  const li = card(cp.name);
  const detail = el("div", undefined, { className: "detail" });
  const at = { checkpointId: cp.id };
  li.append(
    el("strong", cp.name),
    el("small", `Saved · ${when(cp.t)} · ${cp.count} tabs`),
    button("Restore all", () => act({ type: "restorePoint", ...at }, report)),
    button("Reopen missing", () => act({ type: "rollback", ...at }, report)),
    button("Compare with now", async () => detail.replaceChildren(...comparison(await send({ type: "compare", ...at })))),
    button("Delete", () => act({ type: "removeCheckpoint", id: cp.id }, "Checkpoint deleted.")),
    detail
  );
  return li;
}

let chosen = null; // null follows "now"
let comparing = false;
let asked = 0;
const moment = () => chosen ?? data.until;
const choose = (t) => (chosen = t >= data.until ? null : Math.max(t, data.range.from));
const contains = (name, t) => t >= windowStart(name);

function drawMoment() {
  const from = rangeFrom();
  Object.assign($("#slider"), { min: from, max: data.until });
  $("#slider").value = moment();
  $("#when").textContent = when(moment());
  drawTimeline($("#bigTimeline"), { from, to: data.until, spans: data.spans.filter((s) => s.to >= from) }, moment(), goTo, when);
}

async function showMoment() {
  drawMoment();
  const turn = ++asked;
  const reply = await send({ type: comparing ? "compare" : "preview", at: moment() });
  if (turn !== asked) return; // a newer request has been made
  const nodes = comparing
    ? comparison(reply)
    : reply.length ? reply.map((tabs, i) => list(`Window ${i + 1}`, tabs)) : [el("p", "Nothing was open.")];
  $("#preview").replaceChildren(...nodes);
}
function goTo(t) {
  show("time");
  comparing = false;
  choose(t);
  if (!contains(range, moment())) showRange(RANGES.find((r) => contains(r, moment())));
  return showMoment();
}

/** Slider, chart and preview, all from the same data. */
function renderTime() {
  if (chosen !== null) choose(chosen);
  drawMoment();
  if (!$("#time").hidden) run(showMoment)();
}

function renderOpenTabs() {
  const keep = new Set(ticked());
  $("#openTabs").replaceChildren(
    ...data.open.map((t) => {
      const label = el("label", undefined, { className: "tab" });
      const box = el("input", undefined, { type: "checkbox", value: t.key, checked: keep.has(t.key) });
      label.append(box, ` ${t.title}${t.sorted ? "" : "  (Unsorted)"}`);
      return label;
    })
  );
}

function renderSpaces() {
  $("#deleted").replaceChildren(...data.deleted.map((w) => button(`Undo delete: ${w.name}`, () => act({ type: "undoRemove", id: w.id }))));
  const box = $("#spaceList");
  const old = new Map([...box.children].map((li) => [li.dataset.id, li]));
  const focused = document.activeElement;
  const focusedCard = box.contains(focused) ? focused.closest("li.card") : null;
  const controls = (li) => [...li.querySelectorAll("button, input, select")];
  const index = focusedCard ? controls(focusedCard).indexOf(focused) : -1;
  box.replaceChildren(
    ...(data.workspaces.length ? data.workspaces.map((w) => spaceCard(w, old.get(w.id))) : [el("li", "No workspaces yet. Tick some open tabs, name them, then Create.")])
  );
  placePlayer(); // the cards are new, so put an open replay back under its own
  if (index >= 0) {
    const li = [...box.children].find((x) => x.dataset.id === focusedCard.dataset.id);
    // A kept rename box is the same element, so its cursor position survives.
    (focused.isConnected ? focused : li && controls(li)[index])?.focus();
  }
}

/** Drop anything drawn earlier that may show a newly excluded site. */
function clearShown() {
  closePlayer();
  frames = [];
  $("#preview").replaceChildren();
  $("#results").replaceChildren();
  for (const d of document.querySelectorAll("#spaceList .detail")) {
    d.parentElement.removeAttribute("data-ai");
    d.replaceChildren();
  }
  for (const run of aiRuns.values()) run.cancel();
  $("#aiBox").replaceChildren();
}

function renderAi() {
  $("#aiOn").checked = ai.on;
  $("#aiOptions").hidden = !ai.on;
  $("#aiSearch").checked = ai.search;
  $("#aiRecap").checked = ai.recap;
  $("#aiBreak").checked = ai.breakNext;
  $("#aiKeyState").textContent = ai.hasKey ? "A key is saved. It is never shown again." : "No key saved yet.";
  $("#aiModel").replaceChildren(...ai.models.map((m) => el("option", m.label, { value: m.id, selected: m.id === ai.model })));
  $("#aiLog").replaceChildren(
    ...(ai.log.length
      ? ai.log.map((e) => el("li", `${when(e.t)} · ${e.feature} · ${e.items} items · ${e.model} · ${e.outcome}${e.testMode ? " · test mode" : ""}`))
      : [el("li", "Nothing has been sent.")])
  );
  $("#askForm").hidden = !aiReady("search");
  renderBenchControls();
}

/** The benchmark: made-up data only; runs in the service worker, and this panel just shows its progress. */
let benchTimer = null;
let bench = null;
function renderBenchControls() {
  const fill = (sel, fallback) => {
    const keep = sel.value || fallback;
    sel.replaceChildren(...ai.models.map((m) => el("option", m.label, { value: m.id })));
    sel.value = ai.models.some((m) => m.id === keep) ? keep : ai.models[0].id;
  };
  if (!$("#benchA").options.length) {
    fill($("#benchA"), AI.benchmarkModels[0]);
    fill($("#benchB"), AI.benchmarkModels[1]);
  }
  const n = TASKS.length * 2;
  $("#benchNote").textContent = `Runs on your own browsing history (titles and sites only, as for the other AI features). Sends about ${n} requests to Google, each with your page list (up to ${n * 2} if retries are needed). You review and accept what is sent for every run. If there is too little history it uses a made-up sample instead.`;
  $("#benchRun").disabled = !ai.hasKey || bench?.state === "running";
}
let benchTouched = false;
function renderBench(st) {
  bench = st;
  const running = st.state === "running";
  // A run that was going when the extension restarted can be continued from its next task.
  const stuck = (running && st.live === false) || st.state === "interrupted" || st.state === "failed";
  $("#benchResume").hidden = !stuck;
  if (st.models && !benchTouched) {
    $("#benchA").value = st.models[0];
    $("#benchB").value = st.models[1];
  }
  $("#benchRun").disabled = running || !ai.hasKey;
  $("#benchCancel").hidden = !running || st.live === false;
  const p = st.progress;
  const text = {
    none: "",
    running: st.live === false ? "A run was going when the extension restarted. Press Resume to continue." : p ? `Running: ${p.task ?? ""} on ${st.models.indexOf(p.model) ? "model B" : "model A"} (${p.model}), ${Math.min(p.done + 1, p.total)}/${p.total} calls…` : "Running…",
    done: "Finished.",
    cancelled: "Cancelled. Partial results are shown.",
    interrupted: "The run was interrupted (the extension restarted). Partial results are shown. Press Resume to continue from the next task.",
    failed: "The run stopped because of an error. Partial results are shown.",
  }[st.state];
  $("#benchProgress").textContent = text ?? "";
  $("#benchTable").replaceChildren();
  const hasTable = st.table?.length && st.rows?.length;
  if (hasTable) {
    const table = el("table");
    const head = el("tr");
    head.append(el("th", ""), ...st.table.map((r) => el("th", r.label)));
    table.append(head);
    HEADERS.slice(1).forEach((h, i) => {
      const tr = el("tr");
      tr.append(el("th", h), ...st.table.map((r) => el("td", r.cells[i + 1])));
      table.append(tr);
    });
    $("#benchTable").append(table);
  }
  $("#benchMd").hidden = !hasTable;
  $("#benchJson").hidden = !hasTable;
  clearTimeout(benchTimer);
  if (running) benchTimer = setTimeout(pollBench, 1500);
}
async function pollBench() {
  try {
    renderBench(await send({ type: "benchStatus" }));
  } catch {
    benchTimer = setTimeout(pollBench, 3000);
  }
}
$("#benchRun").addEventListener("click", run(async () => {
  if ($("#benchA").value === $("#benchB").value) throw new Notice("Choose two different models.");
  // Show exactly what would go to Google first; the acceptance is for this run only and is not stored.
  const p = await send({ type: "benchPreview" });
  const box = el("div", undefined, { className: "ai" });
  const go = (accept) => async () => {
    $("#benchPreview").replaceChildren();
    renderBench(await send({ type: "benchStart", a: $("#benchA").value, b: $("#benchB").value, accept }));
  };
  if (p.mode === "history") {
    box.append(
      el("b", `What will be sent: ${p.count} of your pages`),
      el("p", `Each of the ${p.requests} requests carries your list of page titles and sites (never addresses, paths or searches), as the Search feature does. Excluded sites are left out. A few titles, as examples:`),
      bullets(p.titles),
      button("Accept and run", go(true)),
      button("Not now", () => $("#benchPreview").replaceChildren())
    );
  } else {
    box.append(
      el("b", "Not enough browsing history yet"),
      el("p", `There are only ${p.count} usable pages, so the benchmark would use a made-up sample (nothing of yours is sent). Browse a little more for a run on your own history.`),
      button("Run with sample data", go(false)),
      button("Not now", () => $("#benchPreview").replaceChildren())
    );
  }
  $("#benchPreview").replaceChildren(box);
}));
$("#benchA").addEventListener("change", () => (benchTouched = true));
$("#benchB").addEventListener("change", () => (benchTouched = true));
$("#benchResume").addEventListener("click", run(async () => renderBench(await send({ type: "benchResume" }))));
$("#benchCancel").addEventListener("click", run(async () => renderBench(await send({ type: "benchCancel" }))));
const copy = (text, done) => run(async () => {
  await navigator.clipboard.writeText(text());
  status(done);
});
$("#benchMd").addEventListener("click", copy(() => bench.markdown, "Table copied."));
$("#benchJson").addEventListener("click", copy(() => JSON.stringify({ models: bench.models, startedAt: bench.startedAt, rows: bench.rows }, null, 2), "Raw results copied."));


function renderSites() {
  $("#siteList").replaceChildren(
    ...data.settings.excluded.map((site) => {
      const li = card(site);
      const remove = button("Remove", () => act({ type: "includeSite", site }, `Removed ${site}.`));
      remove.ariaLabel = `Remove ${site}`;
      li.append(el("span", site), remove);
      return li;
    })
  );
}

function render() {
  renderOpenTabs();
  renderSpaces();
  $("#pointList").replaceChildren(...data.checkpoints.map(pointCard));
  renderTime();
  $("#recording").textContent = data.settings.paused ? "● Paused" : "● Recording";
  $("#recording").classList.toggle("paused", data.settings.paused);
  $("#paused").checked = data.settings.paused;
  renderSites();
  renderAi();
  if (data.notice) status(data.notice);
}

async function refresh() {
  data = await send({ type: "overview" });
  ai = await send({ type: "aiStatus" });
  render();
  renderBench(await send({ type: "benchStatus" })); // shows the last result; reading it sends nothing
}

function show(next) {
  if (next !== view) closePlayer();
  view = next;
  for (const b of document.querySelectorAll("nav button")) b.setAttribute("aria-pressed", String(b.dataset.view === view));
  for (const s of ["spaces", "time", "points", "search", "settings"]) $(`#${s}`).hidden = s !== view;
}

function stop() {
  clearInterval(timer);
  timer = null;
  inPlayer("#play").textContent = "Play";
}
function closePlayer() {
  stop();
  player.hidden = true;
  document.body.append(player); // out of any card that may be redrawn
}
function placePlayer() {
  if (player.hidden) return;
  if (replayAt === null) {
    if ($("#atReplay").nextElementSibling !== player) $("#atReplay").after(player);
    return;
  }
  const li = [...$("#spaceList").children].find((x) => x.dataset.id === replayAt);
  if (li) li.append(player);
  else closePlayer(); // that space has gone
}
function drawFrame() {
  const f = frames[Number(inPlayer("#frame").value)];
  if (!f) return;
  inPlayer("#frameText").textContent = `${when(f.t)}: ${f.text}`;
    // Only the tabs being replayed, from the first step to the last.
  drawTimeline(inPlayer("#replayTimeline"), { from: frames[0].t, to: frames.at(-1).t, spans: frameSpans }, f.t, undefined, when);
  inPlayer("#frameTabs").replaceChildren(
    ...(f.tabs.length
      ? f.tabs.map((t) => el("li", `${t.active ? "▶ " : ""}${t.title}`, { className: t.active ? "active" : "" }))
      : [el("li", "No tabs were open at this step.")])
  );
}
async function startReplay(id) {
  closePlayer();
  const from = view;
  const found = await send({ type: "replay", id });
  if (view !== from) return; // moved on while it was loading
  if (!found.frames.length) return status("Nothing to replay yet.");
  ({ frames, spans: frameSpans } = found);
  replayAt = id;
  inPlayer("#frame").max = frames.length - 1;
  inPlayer("#frame").value = 0;
  player.hidden = false;
  placePlayer();
  drawFrame();
  player.scrollIntoView({ block: "nearest" });
}

for (const b of document.querySelectorAll("nav button")) {
  b.addEventListener("click", run(async () => {
    show(b.dataset.view);
    await refresh();
  }));
}
inPlayer("#play").addEventListener("click", () => {
  if (timer) return stop();
  if (Number(inPlayer("#frame").value) >= frames.length - 1) inPlayer("#frame").value = 0;
  inPlayer("#play").textContent = "Pause";
  // One step per change, so idle time is skipped.
  timer = setInterval(() => {
    const next = Number(inPlayer("#frame").value) + 1;
    if (next >= frames.length) return stop();
    inPlayer("#frame").value = next;
    drawFrame();
  }, Number(inPlayer("#speed").value));
});
inPlayer("#frame").addEventListener("input", drawFrame);
inPlayer("#speed").addEventListener("change", stop);
inPlayer("#closePlayer").addEventListener("click", closePlayer);
inPlayer("#frameRestore").addEventListener("click", run(() => act({ type: "restoreFrame", id: replayAt, seq: frames[Number(inPlayer("#frame").value)].seq }, report)));

$("#newSpace").addEventListener("submit", run(async () => {
  await send({ type: "createWorkspace", name: $("#spaceName").value, keys: ticked() });
  $("#spaceName").value = "";
  for (const c of document.querySelectorAll("#openTabs input")) c.checked = false;
  await refresh();
  status("Workspace created.");
}));
for (const b of document.querySelectorAll("#ranges button")) {
  b.addEventListener("click", run(async () => {
    showRange(b.dataset.range);
    if (chosen !== null && !contains(range, chosen)) chosen = null;
    await liveRefresh();
  }));
}
$("#slider").addEventListener("input", () => {
  comparing = false;
  choose(Number($("#slider").value));
  drawMoment();
});
$("#slider").addEventListener("change", run(showMoment));
$("#atRestore").addEventListener("click", run(() => act({ type: "restorePoint", at: moment() }, report)));
$("#atCompare").addEventListener("click", run(() => {
  comparing = true;
  return showMoment();
}));
$("#atReplay").addEventListener("click", run(() => startReplay(null)));
$("#newPoint").addEventListener("submit", run(async () => {
  await act({ type: "checkpoint", name: $("#pointName").value }, "Checkpoint saved.");
  $("#pointName").value = "";
}));
function renderResults(r) {
  const rows = [
    ...r.workspaces.map((w) => {
      const li = card();
      li.append(el("strong", `Workspace: ${w.name}`), button("Restore", () => act({ type: "restoreWorkspace", id: w.id }, report)));
      return li;
    }),
    ...r.pages.map((p) => {
      const li = card();
      li.append(el("strong", p.title), el("small", when(p.t)), button("Go to that time", () => goTo(p.t)));
      return li;
    }),
  ];
  $("#results").replaceChildren(...(rows.length ? rows : [el("li", "No matches.")]));
}
$("#searchForm").addEventListener("submit", run(async () => renderResults(await send({ type: "search", q: $("#q").value, day: $("#day").value }))));

/** Test mode stopped after the damaged first reply: show the problem and wait. Nothing is sent until the button is pressed. */
function pausedView(m, retry) {
  const pre = el("pre", "");
  pre.textContent = m.raw;
  pre.className = "raw";
  return [
    el("p", `Invalid (damaged on purpose by Test mode): ${m.error}`),
    pre,
    button("Retry once with this error", retry),
  ];
}

/** Ask in plain words. Shows what will be sent first, then the validated answer. */
async function askSearch(q, resume) {
  const box = $("#aiBox");
  if (!ai.accepted.search) {
    box.replaceChildren(await previewBlock({ feature: "search", q }, () => askSearch(q), () => box.replaceChildren()));
    return;
  }
  aiRuns.get("search")?.cancel();
  const note = el("small", "Asking AI…");
  box.replaceChildren(note, button("Cancel", () => aiRuns.get("search")?.cancel()));
  aiRuns.set("search", openPort({ type: "run", feature: "search", q, ...resume }, {
    start: (m) => {
      ai.breakNext = false;
      $("#aiBreak").checked = false;
      note.textContent = `Asking AI about ${m.count} pages…`;
    },
    retry: () => (note.textContent = "Checking the answer again…"),
    done: (m) => {
      $("#results").replaceChildren(); // a plain search shown after an earlier failure is out of date now
      const cards = m.result.matches.map((x) => {
        const li = card();
        li.append(el("strong", x.title), el("small", `${x.host} · ${x.confidence} confidence`), el("div", x.reason), button("Go to that time", () => goTo(x.t)));
        return li;
      });
      const list = el("ul");
      list.append(...(cards.length ? cards : [el("li", "AI found nothing that fits.")]));
      box.replaceChildren(list, ...(m.result.note ? [el("small", m.result.note)] : []), rawBox(m.trace));
    },
    cancelled: () => box.replaceChildren(el("small", "Cancelled.")),
    paused: (m) => box.replaceChildren(...pausedView(m, () => askSearch(q, { retryError: m.error, priorRaw: m.raw }))),
    error: (m) => {
      box.replaceChildren(el("p", m.message), ...(m.detail ? [el("small", m.detail)] : []), ...(m.retry ? [button("Retry", () => askSearch(q))] : []), el("small", "Showing a normal search instead."), rawBox(m.trace));
      run(async () => renderResults(await send({ type: "search", q, day: "" })))();
    },
  }));
}
$("#askForm").addEventListener("submit", run(async () => {
  const q = $("#ask").value.trim();
  if (!q) throw new Notice("Type a question first.");
  await askSearch(q);
}));
$("#paused").addEventListener("change", run(() => act({ type: "settings", paused: $("#paused").checked }, "Saved.")));
$("#excludeForm").addEventListener("submit", run(async () => {
  const { site, added } = await send({ type: "excludeSite", site: $("#site").value });
  $("#site").value = "";
  clearShown();
  await refresh();
  status(added ? `Added ${site}.` : `${site} is already listed.`);
}));
const setAi = (change, done) => run(async () => {
  ai = await send({ type: "aiSettings", ...change });
  renderAi();
  if (done) status(done);
});
$("#aiOn").addEventListener("change", run(async () => {
  await setAi({ on: $("#aiOn").checked }, $("#aiOn").checked ? "AI is on. Add a key, then choose what to use." : "AI is off.")();
}));
$("#aiSearch").addEventListener("change", () => setAi({ search: $("#aiSearch").checked })());
$("#aiRecap").addEventListener("change", () => setAi({ recap: $("#aiRecap").checked })());
$("#aiBreak").addEventListener("change", () => setAi({ breakNext: $("#aiBreak").checked })());
$("#aiModel").addEventListener("change", () => setAi({ model: $("#aiModel").value })());
$("#aiKeyForm").addEventListener("submit", run(async () => {
  ai = await send({ type: "aiSaveKey", key: $("#aiKey").value });
  $("#aiKey").value = ""; // the key is never kept in the page
  renderAi();
  status("Key saved.");
}));
$("#aiKeyClear").addEventListener("click", run(async () => {
  ai = await send({ type: "aiClearKey" });
  renderAi();
  status("Key removed.");
}));
$("#aiTest").addEventListener("click", run(async () => {
  const out = $("#aiTestResult");
  $("#aiTest").disabled = true;
  out.textContent = "Testing…";
  try {
    const r = await Promise.race([
      send({ type: "aiTestKey", sentAt: Date.now() }),
      new Promise((_, no) => setTimeout(() => no(new Notice("The background service did not answer in 40 seconds. Reload the extension and try again.")), 40_000)),
    ]);
    out.textContent = r.message + (r.detail ? ` (${r.detail})` : "");
  } catch (err) {
    out.textContent = err instanceof Notice ? err.message : FALLBACK;
  } finally {
    $("#aiTest").disabled = false;
  }
}));
$("#scroll").addEventListener("click", run(async () => {
  const granted = await chrome.permissions.request({ origins: ["http://*/*", "https://*/*"] });
  status(granted ? "Scroll position will be remembered." : "Permission not granted.");
}));

// Keep up with the browser while the panel is open. Checkpoints, search results and
// settings are left alone, so nothing half typed is lost.
async function liveRefresh() {
  data = await send({ type: "overview" });
  renderOpenTabs();
  renderTime();
  renderSpaces();
}
let pending = null;
// Not restarted by later events, so a busy browser cannot put it off for ever.
const changed = () => {
  pending ??= setTimeout(() => {
    pending = null;
    run(liveRefresh)();
  }, 600);
};
for (const name of ["onCreated", "onRemoved", "onMoved", "onAttached", "onActivated"]) chrome.tabs[name]?.addListener(changed);
chrome.tabs.onUpdated?.addListener((id, change) => {
  if (change.status === "complete" || change.title || change.url) changed();
});

run(refresh)();
