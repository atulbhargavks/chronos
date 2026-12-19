import { AI } from "../aiconfig.js";

export const median = (xs) => {
  const v = xs.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};
/** Nearest-rank percentile. */
export const percentile = (xs, p) => {
  const v = xs.filter(Number.isFinite).sort((a, b) => a - b);
  return v.length ? v[Math.min(v.length - 1, Math.max(0, Math.ceil((p / 100) * v.length) - 1))] : null;
};

/** Estimated cost at list price, or null when the model has no known price. Output includes thinking tokens. */
export const costOf = (price, tokensIn, tokensOut) =>
  price ? ((tokensIn ?? 0) * price.in + (tokensOut ?? 0) * price.out) / 1_000_000 : null;

export const FAILURES = ["busy", "timeout", "quota", "network", "invalid", "wrong", "other"];
/** Failures that say nothing about the model's answers: the service was busy, slow, out of quota or unreachable. */
export const INFRA = ["busy", "timeout", "quota", "network"];

/** One model's rows → the numbers in the table. */
export function summarize(rows, price) {
  const n = rows.length;
  const count = (f) => rows.filter(f).length;
  const rate = (k) => (n ? k / n : null);
  const failures = Object.fromEntries(FAILURES.map((k) => [k, count((r) => r.failure === k)]));
  const tokensIn = rows.reduce((a, r) => a + (r.tokensIn ?? 0), 0);
  const tokensOut = rows.reduce((a, r) => a + (r.tokensOut ?? 0), 0);
  const success = count((r) => r.success);
  const infra = count((r) => INFRA.includes(r.failure));
  const answered = n - infra;
  const searchRows = rows.filter((r) => r.kind === "search");
  const top1 = searchRows.filter((r) => r.top1).length;
  // Cost needs usage numbers; if any reply came back without them the total would be wrong, so it is unknown.
  const usageKnown = !rows.some((r) => r.usageMissing);
  const validFirst = count((r) => r.validFirst);
  const validAfterRetry = count((r) => r.validAfterRetry);
  return {
    n, success, successRate: rate(success),
    infra, answered, answeredSuccessRate: answered ? success / answered : null,
    top1, searchTasks: searchRows.length,
    validFirst, validFirstRate: rate(validFirst),
    validAfterRetry, validAfterRetryRate: rate(validAfterRetry),
    retries: count((r) => r.retried), failures,
    medianMs: median(rows.map((r) => r.totalMs)), p95Ms: percentile(rows.map((r) => r.totalMs), 95),
    medianTtftMs: median(rows.map((r) => r.ttftMs)),
    tokensIn, tokensOut, cost: usageKnown ? costOf(price, tokensIn, tokensOut) : null,
  };
}

export const priceOf = (id) => AI.models.find((m) => m.id === id)?.price ?? null;
export const labelOf = (id) => AI.models.find((m) => m.id === id)?.label ?? id;

const pct = (x) => (x === null ? "–" : `${Math.round(x * 100)}%`);
const ms = (x) => (x === null ? "–" : `${Math.round(x)} ms`);
const money = (x) => (x === null ? "unknown" : `$${x.toFixed(x < 0.01 ? 4 : 2)}`);
const fails = (f, list) => list.filter((k) => f[k]).map((k) => `${f[k]} ${k}`).join(", ") || "none";

/** The short table: one row per model. */
export function tableRows(result) {
  return result.models.map((id) => {
    const s = summarize(result.rows.filter((r) => r.model === id), priceOf(id));
    return {
      model: id, label: labelOf(id), s,
      cells: [
        id, `${s.success}/${s.n} (${pct(s.successRate)})`, `${s.success}/${s.answered} (${pct(s.answeredSuccessRate)})`, `${s.top1}/${s.searchTasks}`,
        pct(s.validFirstRate), pct(s.validAfterRetryRate), String(s.retries), `${s.infra}${s.infra ? ` (${fails(s.failures, INFRA)})` : ""}`, fails(s.failures, FAILURES.filter((k) => !INFRA.includes(k))),
        ms(s.medianMs), ms(s.p95Ms), ms(s.medianTtftMs), `${s.tokensIn} / ${s.tokensOut}`, money(s.cost),
      ],
    };
  });
}
export const HEADERS = ["Model", "Success (all tasks)", "Success (answered only)", "Top-1 (search)", "Valid 1st try", "Valid after retry", "Retries", "Infrastructure failures", "Other failures", "Median", "p95", "Median 1st token", "Tokens in / out", "Est. cost (list price)"];

export function toMarkdown(result) {
  const lines = [`| ${HEADERS.join(" | ")} |`, `|${HEADERS.map(() => "---").join("|")}|`];
  for (const r of tableRows(result)) lines.push(`| ${r.cells.join(" | ")} |`);
  if (result.data) lines.push("", result.data.mode === "history" ? `Data: your browsing history (${result.data.pageCount} pages), tasks generated from it` : "Data: sample data (a made-up set of 40 pages; there was too little browsing history)");
  return lines.join("\n");
}
