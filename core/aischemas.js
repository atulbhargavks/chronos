import { parseReply, forModel } from "./validate.js";

export const retryPrompt = (prompt, error) => `${prompt}\n\nYour previous reply was rejected: ${error}\nReply again with corrected JSON only.`;

/**
 * Run any validated task against a client with `stream({model, prompt, schema, signal, onDelta, budget, trace})`.
 * Every reply is parsed and checked by `validate(value)` ("" when fine, else a plain message). If a reply fails, one
 * retry is made with the exact error. Never throws for a bad reply, only for transport errors.
 * Returns {valid, firstTryValid, retried, value, attempts:[{raw, verdict}], latency:{ttftMs,totalMs}, tokens:{in,out}}.
 */
export async function runValidated(client, { model, prompt, schema, validate }, { signal, onDelta, onAttempt, budget = { left: 2 }, trace, clock = () => performance.now(), attempts = [] } = {}) {
  const t0 = clock();
  let ttftMs = null;
  const tokens = { in: null, out: null };
  let lastError = "";
  const outcome = (valid, value, attempt) => ({
    valid, firstTryValid: valid && attempt === 0, retried: attempts.length > 1, value: valid ? value : null, attempts,
    latency: { ttftMs, totalMs: Math.round(clock() - t0) }, tokens,
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt && budget.left < 1) break;
    onAttempt?.(attempt);
    let text = "";
    const result = await client.stream({
      model, prompt: attempt ? retryPrompt(prompt, lastError) : prompt, schema: forModel(schema), signal, budget, trace,
      onDelta(chunk) {
        ttftMs ??= Math.round(clock() - t0);
        text += chunk;
        onDelta?.(chunk, text, attempt);
      },
    });
    tokens.in = (tokens.in ?? 0) + (result?.usage?.in ?? 0) || null;
    tokens.out = (tokens.out ?? 0) + (result?.usage?.out ?? 0) || null;
    const raw = String(result?.text ?? text);
    const parsed = parseReply(raw);
    lastError = parsed.error || validate(parsed.value);
    attempts.push({ raw, verdict: lastError || "valid" });
    if (!lastError) return outcome(true, parsed.value, attempt);
  }
  return outcome(false, null, 1);
}
