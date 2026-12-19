/** An error whose message is meant for the person using the panel. */
export class UserError extends Error {}

/** Hide anything that looks like a secret: Google keys, sk- keys, key=/token=/secret= values, long tokens. */
export function mask(text) {
  return String(text ?? "")
    .replace(/AIza[\w-]{6,}/g, "***")
    .replace(/\bsk-[\w-]{4,}/gi, "***")
    .replace(/\b(key|token|secret|password|passwd|pwd|auth|apikey|api_key|access_token)=[^\s&"']+/gi, "$1=***")
    .replace(/\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{24,}\b/g, "***");
}

/** A problem talking to the model, with a kind: key, model, quota, route, server, network, empty, budget or other. */
export class AiError extends UserError {
  constructor(message, kind = "other", detail = "") {
    super(message);
    this.kind = kind;
    this.detail = detail; // safe facts about what happened (route, status, Google's words), never the key
  }
}

/** Where a request got to, in order, with milliseconds: so a hang names the last stage it reached. */
export function makeTrace(start = Date.now()) {
  const marks = [];
  const mark = (stage) => marks.push([String(stage), Math.max(0, Date.now() - start)]);
  const last = () => marks.at(-1)?.[0] ?? "nothing";
  const text = () => mask(`stages: ${marks.map(([s, ms]) => `${ms}ms ${s}`).join("; ") || "none"}; last stage: ${last()}`);
  return { mark, last, text, marks };
}
