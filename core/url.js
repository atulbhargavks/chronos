const TRACKING = /^(utm_.*|fbclid|gclid|msclkid|mc_cid|mc_eid|igshid)$/i;
const RESTORABLE = new Set(["http:", "https:", "ftp:", "file:"]);

export function parseUrl(raw) {
  if (typeof raw !== "string" || !raw) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

/** Only these can be reopened by an extension. Blocks javascript:, data:, chrome: etc. */
export function isRestorable(raw) {
  const u = parseUrl(raw);
  return !!u && RESTORABLE.has(u.protocol);
}

/** Comparison key: ignores tracking params, param order and plain #anchors. */
export function normalizeUrl(raw) {
  const u = parseUrl(raw);
  if (!u) return String(raw ?? "");
  for (const key of [...u.searchParams.keys()]) {
    if (TRACKING.test(key)) u.searchParams.delete(key);
  }
  u.searchParams.sort();
  // "#/route" and "#!/route" are real pages in single-page apps; "#section" is not.
  if (!/^#!?\//.test(u.hash)) u.hash = "";
  return u.toString();
}

export function domainOf(raw) {
  const u = parseUrl(raw);
  return u ? u.hostname.replace(/^www\./, "") : "";
}

/** The one test for "never recorded": the site itself or any subdomain of it. */
export function isExcluded(url, excluded) {
  const d = domainOf(url).replace(/\.$/, "");
  return excluded.some((x) => d === x || d.endsWith("." + x));
}

/** The hostname for one typed site or pasted link, or "" if it is not one. */
export function siteFrom(input) {
  const text = String(input ?? "").trim();
  // "mailto:x" is a scheme; "localhost:3000" is a host and port.
  if (!text || /\s/.test(text) || (!/^https?:\/\//i.test(text) && /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(text))) return "";
  const host = domainOf(/^https?:\/\//i.test(text) ? text : `https://${text}`).replace(/\.$/, "");
  return host === "localhost" || /^[a-z0-9_-]+(\.[a-z0-9_-]+)+$/.test(host) ? host : "";
}

const SECRET = /^(access_token|id_token|refresh_token|token|auth|api_?key|key|secret|client_secret|password|passwd|pwd|signature|sig|session(_?id)?|sid|x-amz-.*)$/i;

/** Remove credentials from a URL before it is ever stored. */
export function sanitizeUrl(raw) {
  const u = parseUrl(raw);
  if (!u) return "";
  let changed = !!(u.username || u.password);
  u.username = "";
  u.password = "";
  for (const key of [...u.searchParams.keys()]) {
    if (SECRET.test(key)) {
      u.searchParams.delete(key);
      changed = true;
    }
  }
  if (/(access_token|id_token|refresh_token)=/i.test(u.hash)) {
    u.hash = "";
    changed = true;
  }
  return changed ? u.toString() : raw;
}
