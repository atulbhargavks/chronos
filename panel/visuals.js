// Drawing for the timeline. Titles are set with textContent only.
export const COLORS = ["#7f77dd", "#d4537e", "#1d9e75", "#ef9f27", "#378add", "#d85a30"];

export function colorFor(text) {
  let h = 0;
  for (const c of String(text)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length];
}

const div = (className) => Object.assign(document.createElement("div"), { className });
const percent = (t, from, to) => (to > from ? Math.min(100, Math.max(0, ((t - from) / (to - from)) * 100)) : 0);

/** One coloured bar per tab, from when it opened to when it closed, with a labelled playhead. */
export function drawTimeline(box, { from, to, spans }, cursor, onPick, format) {
  const lanes = div("lanes");
  for (const s of spans) {
    const bar = div("bar");
    const left = percent(s.from, from, to);
    const width = percent(s.to, from, to) - left;
    bar.style.left = `min(${left}%, calc(100% - 4px))`;
    bar.style.width = `${width}%`; // true length: never past its close
    bar.style.setProperty("--c", colorFor(s.site));
    bar.title = s.title;
    const lane = div("lane");
    lane.append(bar);
    if (width >= 25) bar.textContent = s.title;
    else {
      // Too short to hold its name: a solid marker, with the name as plain text beside it.
      bar.classList.add("tiny");
      const name = Object.assign(div("barname"), { textContent: s.title, title: s.title });
      if (left >= 50) name.style.right = `calc(${100 - left}% + 8px)`;
      else name.style.left = `calc(${left + width}% + 8px)`;
      lane.append(name);
    }
    lanes.append(lane);
  }
  const head = div("playhead");
  const at = percent(cursor ?? to, from, to);
  head.style.left = `${at}%`;
  const label = Object.assign(div("playlabel"), { textContent: format(cursor ?? to) });
  label.style.transform = `translateX(-${at}%)`; // stays inside the chart at both ends
  head.append(label);
  lanes.append(head);
  if (onPick) {
    lanes.addEventListener("click", (e) => {
      const r = lanes.getBoundingClientRect();
      onPick(Math.round(from + ((e.clientX - r.left) / r.width) * (to - from)));
    });
  }
  if (!spans.length) lanes.append(Object.assign(div("empty"), { textContent: "Nothing was recorded as open in this time." }));
  const axis = div("axis");
  for (const t of [from, to]) axis.append(Object.assign(document.createElement("span"), { textContent: format(t) }));
  const scroll = div("scroll");
  scroll.append(lanes);
  const at0 = box.querySelector(".scroll")?.scrollTop ?? 0;
  box.replaceChildren(scroll, axis);
  scroll.scrollTop = at0; // a redraw must not lose the place
}
