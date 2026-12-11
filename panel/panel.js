import { drawTimeline, colorFor } from "./visuals.js";

const $ = (s) => document.querySelector(s);
let data = null;
let frames = [];
let frameSpans = [];
let timer = null;
const player = $("#player"); // moved to wherever Replay was clicked
let replayAt = null; // a workspace id, or null for "Replay everything"
let view = "spaces";

const status = (text) => ($("#status").textContent = text);
const when = (t) => new Date(t).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

async function send(message) {
  const reply = await chrome.runtime.sendMessage(message);
  if (!reply?.ok) throw new Error(reply?.error ?? "No response from CHRONOS.");
  return reply.data;
}
const run = (fn) => async (event) => {
  event?.preventDefault?.();
  try {
    await fn(event);
  } catch (err) {
    status(err.message);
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
  const recap = async () => {
    li.dataset.open = "recap";
    const r = await send({ type: "recap", id: ws.id });
    if (li.dataset.open !== "recap") return;
    detail.replaceChildren(el("b", r.lastAt ? `From ${when(r.from)} to ${when(r.lastAt)}` : ""), ...r.lines.map((l) => el("div", l)));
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
      detail.replaceChildren(...old.querySelector(".detail").childNodes);
      run(recap)();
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
  for (const d of document.querySelectorAll("#spaceList .detail")) d.replaceChildren();
}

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
  if (data.notice) status(data.notice);
}

async function refresh() {
  data = await send({ type: "overview" });
  render();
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
  $("#play").textContent = "Play";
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
  const f = frames[Number($("#frame").value)];
  $("#frameText").textContent = `${when(f.t)}: ${f.text}`;
    // Only the tabs being replayed, from the first step to the last.
  drawTimeline($("#replayTimeline"), { from: frames[0].t, to: frames.at(-1).t, spans: frameSpans }, f.t, undefined, when);
  $("#frameTabs").replaceChildren(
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
  $("#frame").max = frames.length - 1;
  $("#frame").value = 0;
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
$("#play").addEventListener("click", () => {
  if (timer) return stop();
  if (Number($("#frame").value) >= frames.length - 1) $("#frame").value = 0;
  $("#play").textContent = "Pause";
  // One step per change, so idle time is skipped.
  timer = setInterval(() => {
    const next = Number($("#frame").value) + 1;
    if (next >= frames.length) return stop();
    $("#frame").value = next;
    drawFrame();
  }, Number($("#speed").value));
});
$("#frame").addEventListener("input", drawFrame);
$("#speed").addEventListener("change", stop);
$("#closePlayer").addEventListener("click", closePlayer);
$("#frameRestore").addEventListener("click", run(() => act({ type: "restoreFrame", id: replayAt, seq: frames[Number($("#frame").value)].seq }, report)));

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
$("#searchForm").addEventListener("submit", run(async () => {
  const r = await send({ type: "search", q: $("#q").value, day: $("#day").value });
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
}));
$("#paused").addEventListener("change", run(() => act({ type: "settings", paused: $("#paused").checked }, "Saved.")));
$("#excludeForm").addEventListener("submit", run(async () => {
  const { site, added } = await send({ type: "excludeSite", site: $("#site").value });
  $("#site").value = "";
  clearShown();
  await refresh();
  status(added ? `Added ${site}.` : `${site} is already listed.`);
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
