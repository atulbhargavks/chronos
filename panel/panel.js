import { drawTimeline, colorFor } from "./visuals.js";

const $ = (s) => document.querySelector(s);
let data = null;
let frames = [];
let timer = null;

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
const timeline = () => ({ from: data.spans[0]?.from ?? data.range.from, to: data.until, spans: data.spans });
const ticked = () => [...document.querySelectorAll("#openTabs input:checked")].map((c) => c.value);

const report = (r) =>
  status(`Opened ${r.tabs} tabs.` + (r.failed.length ? ` Could not open: ${r.failed.join(", ")}` : ""));

/** Send a change, redraw, then say what happened. */
async function act(message, done) {
  const result = await send(message);
  await refresh();
  if (typeof done === "function") done(result);
  else if (done) status(done);
}

function spaceCard(ws) {
  const li = card(ws.id);
  const detail = el("div", undefined, { className: "detail" });
  const title = el("strong", ws.name);
  let armed = false;
  const del = button("Delete", async () => {
    if (!armed) {
      armed = true;
      del.textContent = "Click again to delete";
      return;
    }
    await act({ type: "remove", id: ws.id }, "Deleted. You can undo for 10 minutes.");
  });
  del.className = "danger";
  const restore = button("Restore", () => act({ type: "restoreWorkspace", id: ws.id }, report));
  restore.className = "primary";
  li.append(
    title,
    el("small", `${ws.tabs.length} tabs · last used ${when(ws.lastUsedAt)}`),
    restore,
    button("What was I doing?", async () => {
      const r = await send({ type: "recap", id: ws.id });
      detail.replaceChildren(el("b", r.lastAt ? `From ${when(r.from)} to ${when(r.lastAt)}` : ""), ...r.lines.map((l) => el("div", l)));
    }),
    button("Replay", () => startReplay(ws.id)),
    button("Tabs", () => {
      detail.replaceChildren(
        ...ws.tabs.map((t) => {
          const row = el("div");
          row.append(button("Remove", () => act({ type: "removeTab", id: ws.id, key: t.key })), el("span", t.title || t.url));
          return row;
        })
      );
    }),
    button("Add ticked", () => act({ type: "addTabs", id: ws.id, keys: ticked() }, "Added.")),
    button("Rename", () => {
      const form = el("form");
      const input = el("input", undefined, { value: ws.name, maxLength: 80, ariaLabel: "New name" });
      form.append(input, el("button", "OK"));
      form.addEventListener("submit", run(() => act({ type: "rename", id: ws.id, name: input.value })));
      title.replaceChildren(form);
      input.select();
    }),
    del,
    detail
  );
  return li;
}

const comparison = (d) => [list("Opened since", d.added), list("Missing now", d.removed), list("Moved", d.moved)];

function pointCard(cp) {
  const li = card(cp.name);
  const detail = el("div", undefined, { className: "detail" });
  const at = { checkpointId: cp.id };
  li.append(
    el("strong", cp.name),
    el("small", `${cp.auto ? "Automatic" : "Saved"} · ${when(cp.t)} · ${cp.count} tabs`),
    button("Restore all", () => act({ type: "restorePoint", ...at }, report)),
    button("Reopen missing", () => act({ type: "rollback", ...at }, report)),
    button("Compare with now", async () => detail.replaceChildren(...comparison(await send({ type: "compare", ...at })))),
    button("Delete", () => act({ type: "removeCheckpoint", id: cp.id }, "Checkpoint deleted.")),
    detail
  );
  return li;
}

const moment = () => Number($("#slider").value);

async function showMoment() {
  $("#when").textContent = when(moment());
  drawTimeline($("#bigTimeline"), timeline(), moment(), goTo);
  const windows = await send({ type: "preview", at: moment() });
  $("#preview").replaceChildren(
    ...(windows.length ? windows.map((tabs, i) => list(`Window ${i + 1}`, tabs)) : [el("p", "Nothing was open.")])
  );
}
function goTo(t) {
  show("time");
  $("#slider").value = t;
  return showMoment();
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
  $("#spaceList").replaceChildren(
    ...(data.workspaces.length ? data.workspaces.map(spaceCard) : [el("li", "No workspaces yet. Tick some open tabs, name them, then Create.")])
  );
}

/** Drop anything drawn earlier that may show a newly excluded site. */
function clearShown() {
  stop();
  frames = [];
  $("#player").hidden = true;
  $("#preview").replaceChildren();
  $("#results").replaceChildren();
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
  Object.assign($("#slider"), { min: data.range.from, max: data.range.to + 1000 });
  $("#moments").replaceChildren(
    ...data.moments.map((m) => {
      const li = el("li");
      li.append(
        button(when(m.t), () => goTo(m.t)),
        el("span", `${m.opened} opened, ${m.closed} closed${m.branched ? " · after a restore" : ""}`)
      );
      return li;
    })
  );
  drawTimeline($("#miniTimeline"), timeline(), data.until, goTo);
  drawTimeline($("#bigTimeline"), timeline(), data.until, goTo);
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

function show(view) {
  for (const b of document.querySelectorAll("nav button")) b.setAttribute("aria-pressed", String(b.dataset.view === view));
  for (const s of ["spaces", "time", "points", "search", "settings"]) $(`#${s}`).hidden = s !== view;
}

function stop() {
  clearInterval(timer);
  timer = null;
  $("#play").textContent = "Play";
}
function drawFrame() {
  const f = frames[Number($("#frame").value)];
  $("#frameText").textContent = `${when(f.t)}: ${f.text}`;
  drawTimeline($("#replayTimeline"), timeline(), f.t);
  $("#frameTabs").replaceChildren(...f.tabs.map((t) => el("li", `${t.active ? "▶ " : ""}${t.title}`, { className: t.active ? "active" : "" })));
}
async function startReplay(id) {
  stop();
  frames = await send({ type: "replay", id });
  if (!frames.length) return status("Nothing to replay yet.");
  $("#frame").max = frames.length - 1;
  $("#frame").value = 0;
  $("#player").hidden = false;
  drawFrame();
  $("#player").scrollIntoView();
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
$("#closePlayer").addEventListener("click", () => {
  stop();
  $("#player").hidden = true;
});
$("#frameRestore").addEventListener("click", run(() => act({ type: "restorePoint", at: frames[Number($("#frame").value)].t }, report)));

$("#newSpace").addEventListener("submit", run(async () => {
  await send({ type: "createWorkspace", name: $("#spaceName").value, keys: ticked() });
  $("#spaceName").value = "";
  for (const c of document.querySelectorAll("#openTabs input")) c.checked = false;
  await refresh();
  status("Workspace created.");
}));
$("#slider").addEventListener("change", run(showMoment));
$("#atRestore").addEventListener("click", run(() => act({ type: "restorePoint", at: moment() }, report)));
$("#atCompare").addEventListener("click", run(async () => $("#preview").replaceChildren(...comparison(await send({ type: "compare", at: moment() })))));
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

// Keep up with the browser while the panel is open. Only the open tabs, timeline and
// space cards are redrawn, so a chosen moment or half-typed setting is left alone.
async function liveRefresh() {
  data = await send({ type: "overview" });
  renderOpenTabs();
  drawTimeline($("#miniTimeline"), timeline(), data.until, goTo);
  // Do not wipe an open recap, tab list or rename box.
  const inUse = document.querySelector("#spaceList .detail:not(:empty), #spaceList form");
  if (!inUse) renderSpaces();
}
let pending = null;
const changed = () => {
  clearTimeout(pending);
  pending = setTimeout(run(liveRefresh), 600);
};
for (const name of ["onCreated", "onRemoved", "onMoved", "onAttached", "onActivated"]) chrome.tabs[name]?.addListener(changed);
chrome.tabs.onUpdated?.addListener((id, change) => {
  if (change.status === "complete" || change.title || change.url) changed();
});

run(refresh)();
