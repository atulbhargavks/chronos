import { AI } from "./aiconfig.js";
import { parseUrl, domainOf, isExcluded } from "./url.js";

const FIELDS = ["id", "title", "host", "time", "action"];
/** Things a title can carry that must not leave: addresses of any shape, emails, long token-like strings. */
const SCRUBS = [
  [/\b[\w.-]*(?:key|token|secret|password|passwd|pwd|auth|sig|session)[\w.-]*\s*=\s*\S+/gi, () => "(secret)"],
  [/\b(?:sk|pk|rk|ghp|gho|xox[abps]|AIza|AKIA)[-_]?[A-Za-z0-9_-]{6,}/g, () => "(code)"],
  [/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, (m) => domainOf(m) || "link"],
  [/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, () => "(email)"],
  [/\b[\w-]+(\.[\w-]+)+(:\d+)?[/?#]\S*/g, (m) => m.split(/[/?#]/)[0]],
  [/\S*\?\S*=\S*/g, () => "(link)"],
  [/\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{20,}\b/g, () => "(code)"],
  [/[A-Za-z0-9+/=_-]{32,}/g, () => "(code)"],
];
const scrub = (text) => SCRUBS.reduce((t, [re, to]) => t.replace(re, to), text);
const clean = (text) => String(text ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 500);

/** One typed or picked title, scrubbed the same way as every title that leaves. */
export const scrubTitle = (text, max = AI.titleChars) => scrub(clean(text)).slice(0, max).trim();

/**
 * The only door to the model. Takes {url, title, t, action?} and returns what may leave:
 * no excluded sites, nothing while recording is paused, web pages only, and only a
 * shortened title, the site name and the time. Paths, queries and fragments never pass.
 * Items keep a numeric `t` for the panel; `payload` below is what is actually sent.
 */
export function redact(items, { excluded = [], paused = false, prefix = "p", max = AI.maxItems } = {}) {
  if (paused) return [];
  const kept = [];
  for (const item of items) {
    const u = parseUrl(item?.url);
    if (!u || (u.protocol !== "https:" && u.protocol !== "http:")) continue;
    if (isExcluded(item.url, excluded)) continue;
    const host = domainOf(item.url);
    if (!host) continue;
    // A page with no title is often "titled" with its address: never let that carry a path or query out.
    let title = scrub(clean(item.title)).slice(0, AI.titleChars).trim(); // scrubbed whole, then shortened
    if (title.toLowerCase().includes(host) && /[/?#]/.test(title)) title = host;
    title ||= host;
    kept.push({ title, host, t: item.t, action: item.action });
  }
  return kept.slice(-max).map((x, i) => ({ ...x, id: `${prefix}${i + 1}`, time: new Date(x.t).toISOString().slice(0, 16) + "Z" }));
}

/** Exactly the fields that are sent. */
export const payload = (items) =>
  JSON.stringify(items.map((x) => Object.fromEntries(FIELDS.filter((f) => x[f] !== undefined).map((f) => [f, x[f]]))));
