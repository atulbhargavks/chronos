// Drawing for the timeline. Titles are set with textContent only.
export const COLORS = ["#7f77dd", "#d4537e", "#1d9e75", "#ef9f27", "#378add", "#d85a30"];

export function colorFor(text) {
  let h = 0;
  for (const c of String(text)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length];
}

const div = (className) => Object.assign(document.createElement("div"), { className });
const percent = (t, from, to) => (to > from ? Math.min(100, Math.max(0, ((t - from) / (to - from)) * 100)) : 0);

/** One coloured bar per tab, from when it opened to when it closed, with a playhead. */
export function drawTimeline(box, { from, to, spans }, cursor, onPick) {
  const lanes = div("lanes");
  for (const s of spans) {
    const bar = div("bar");
    const left = Math.min(percent(s.from, from, to), 92);
    bar.style.left = `${left}%`;
    bar.style.width = `${Math.max(8, percent(s.to, from, to) - left)}%`;
    bar.style.setProperty("--c", colorFor(s.site));
    bar.textContent = bar.title = s.title;
    const lane = div("lane");
    lane.append(bar);
    lanes.append(lane);
  }
  const head = div("playhead");
  head.style.left = `${percent(cursor ?? to, from, to)}%`;
  lanes.append(head);
  if (onPick) {
    lanes.addEventListener("click", (e) => {
      const r = lanes.getBoundingClientRect();
      onPick(Math.round(from + ((e.clientX - r.left) / r.width) * (to - from)));
    });
  }
  if (!spans.length) lanes.append(Object.assign(div("empty"), { textContent: "Your history will appear here as you browse." }));
  box.replaceChildren(lanes);
}
