import { AI } from "./aiconfig.js";
import { AiError, UserError, mask } from "./errors.js";

const MESSAGES = {
  key: "Your key was not accepted. Check it in Settings.",
  model: "This model isn't available for new keys. Pick another.",
  billing: "This model needs billing credits in AI Studio (Pro has no free tier). Try Flash-Lite or add credits.",
  quota: "No free quota for this model on your key (try Flash-Lite or add billing).",
  timeout: "Gemini did not answer in time. Try again, or try another model.",
  busy: "Gemini is busy right now. Try again in a moment.",
  blocked: "Gemini declined to answer this request.",
  server: "Gemini had a problem. Try again in a moment.",
  network: "Could not reach Gemini. Check your connection and the AI permission.",
  empty: "Gemini sent an empty answer. Try again.",
  budget: "Stopped, to avoid sending extra requests.",
  other: "Gemini could not process the request.",
  route: "Gemini could not process the request.",
};
const fail = (kind, detail = "") => new AiError(MESSAGES[kind], kind, detail);

/** What went wrong, from the status and the error body. The body is read, never shown. */
export function classify(status, body) {
  return read(status, body).kind;
}

/** Kind plus Google's own error status and message, from a response. */
export function read(status, body) {
  let info = {};
  try {
    info = JSON.parse(body)?.error ?? {};
  } catch {}
  const text = `${info.status ?? ""} ${info.code ?? ""} ${info.message ?? ""} ${JSON.stringify(info.details ?? "")}`.toLowerCase();
  const kindOf = () => {
    if (status === 402 || /prepayment|credits are depleted|billing (account|is)|payment required/.test(text)) return "billing";
    if (status === 429 || info.status === "RESOURCE_EXHAUSTED") return "quota";
    if (status === 401 || status === 403 || /api[_ ]key|api_key_invalid|unauthenticated|permission_denied/.test(text)) return "key";
    // Overload first: a "model is overloaded/unavailable" message is not a missing model.
    const code = String(info.code ?? "").toLowerCase();
    if (status >= 500 || info.status === "UNAVAILABLE" || /unavailable/.test(code) || /overloaded|high demand|temporarily|try again later/.test(text)) return "busy";
    if (/model/.test(text) && (status === 404 || info.status === "NOT_FOUND" || /is not found|not supported for|invalid model/.test(text))) return "model";
    // A refused request shape (or a missing route) is worth one try on the older route.
    // Any other 400 about the arguments is treated the same way: it cannot be told apart from a shape problem.
    if (status === 404 || status === 405 || (status === 400 && info.status !== "FAILED_PRECONDITION")) return "route";
    return "other";
  };
  return { kind: kindOf(), gstatus: String(info.status ?? ""), gmessage: String(info.message ?? "") };
}

/** Any text a reply or event carries, in the shapes the docs show (steps/outputs/candidates/delta). */
export function textOf(e) {
  if (!e || typeof e !== "object") return "";
  const out = [];
  const walk = (node, depth) => {
    if (!node || depth > 6) return;
    if (Array.isArray(node)) return node.forEach((n) => walk(n, depth + 1));
    if (typeof node !== "object") return;
    if (typeof node.text === "string") out.push(node.text);
    else if (typeof node.output_text === "string") out.push(node.output_text);
    for (const k of ["delta", "content", "parts", "candidates", "steps", "outputs", "interaction"]) walk(node[k], depth + 1);
  };
  walk(e, 0);
  return out.join("");
}

/** The responseSchema subset: our own checks keep the strict keys, so the request omits additionalProperties. */
const forGenerate = (schema) => JSON.parse(JSON.stringify(schema ?? {}), (k, v) => (k === "additionalProperties" && typeof v === "boolean" ? undefined : v));
const generationConfig = (schema) => ({
  responseMimeType: "application/json",
  responseSchema: forGenerate(schema),
  ...(AI.thinkingLevel ? { thinkingConfig: { thinkingLevel: AI.thinkingLevel } } : {}),
});

/** Reject as soon as the signal aborts, even if the thing waited on (a fake, a stalled body) ignores it. */
const raceAbort = (promise, signal) =>
  !signal ? promise : new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });

/** Gemini over HTTP. The key lives in extension storage and is only ever put in a request header. */
export function createGemini(storage, fetchImpl = (...args) => fetch(...args), { backoffMs = 1500 } = {}) {
  const getKey = async () => (await storage.get(AI.keyStorage))[AI.keyStorage] ?? "";

  /** Safe facts for the Settings line and console: where, what Google said, never the key or any user data. */
  const describe = (ctx, http, gstatus = "", gmessage = "") =>
    mask(`route ${ctx.route}, model ${ctx.model}, ${http}${gstatus ? `, ${gstatus}` : ""}${gmessage ? `: ${gmessage}` : ""}`).slice(0, 320);

  /** What the stream looked like: event names, a masked start of anything odd, and whether it ended. */
  const streamFacts = (d) =>
    mask(`HTTP ${d.http ?? "none"}, ${d.count} events [${d.names.slice(0, 8).join(", ")}], stream ${d.ended ? "ended" : "did not end"}${d.sample ? `, sample: ${d.sample}` : ""}`);

  async function request(url, body, key, signal, budget, ctx) {
    const path = new URL(url).pathname.replace(/\/v1beta\//, "/");
    // One ask may cost at most this many requests, whatever happens.
    if (budget.left-- <= 0) throw fail("budget");
    const headers = { "Content-Type": "application/json", "x-goog-api-key": key };
    let res;
    ctx.trace?.mark(`fetch started ${path}`);
    try {
      res = await raceAbort(fetchImpl(url, { method: "POST", headers, body: JSON.stringify(body), signal }), signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      throw fail("network", describe(ctx, "no response"));
    }
    ctx.http = res.status;
    ctx.trace?.mark(`response headers HTTP ${res.status}`);
    if (!res.ok) {
      const text = await raceAbort(Promise.resolve(res.text?.() ?? "").catch(() => ""), signal);
      const r = read(res.status, String(text).slice(0, 4000));
      throw fail(r.kind, describe(ctx, `HTTP ${res.status}`, r.gstatus, r.gmessage));
    }
    return res;
  }

  /**
   * Server-sent events as {name, data} (data parsed JSON). Tolerates CRLF, LF or CR line ends,
   * `data:` with or without a space, several data lines, an `event:` line, [DONE], a last event with
   * no blank line after it, and a body that ends without any completion event.
   */
  async function* events(res, signal, diag) {
    const reader = res.body.getReader();
    const stop = () => {
      try {
        reader.cancel?.()?.catch?.(() => {});
      } catch {}
    };
    signal?.addEventListener("abort", stop, { once: true });
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await raceAbort(reader.read(), signal);
        if (!diag.first) {
          diag.first = true;
          diag.trace?.mark("first body chunk");
        }
        buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done });
        const parts = buffer.split(/\r\n\r\n|\n\n|\r\r/);
        buffer = done ? "" : parts.pop();
        for (const part of parts) {
          const lines = part.split(/\r\n|\n|\r/);
          const name = lines.find((l) => l.startsWith("event:"))?.slice(6).trim() ?? "";
          const data = lines.filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n").trim();
          if (!data || data === "[DONE]") continue;
          let json;
          try {
            json = JSON.parse(data);
          } catch {
            diag.count++;
            diag.names.push(name || "(unparsed)");
            diag.sample ||= data.slice(0, 150);
            continue;
          }
          yield { name, data: json };
        }
        if (done) {
          diag.ended = true;
          return;
        }
      }
    } finally {
      signal?.removeEventListener("abort", stop);
    }
  }

  const complain = (e, ctx) => {
    const code = Number(e.error?.code) || 500;
    const r = read(code, JSON.stringify({ error: e.error }));
    throw fail(r.kind, describe(ctx, `HTTP ${code} (in stream)`, r.gstatus, r.gmessage));
  };

  /** Read a stream, collecting text from known delta events and, failing those, from any event that carries text. */
  async function collect(res, signal, diag, ctx, onDelta, kinds) {
    let text = "";
    let spare = "";
    let usage = null;
    for await (const { name, data: e } of events(res, signal, diag)) {
      const type = e.event_type ?? e.type ?? name ?? "";
      diag.count++;
      diag.names.push(String(type || "(unnamed)").slice(0, 40));
      if (e.error || type === "error") complain(e, ctx);
      const got = kinds.delta(e, type);
      const u = kinds.usage(e, type);
      if (u) usage = u; // usage rides on text chunks too; the last report wins
      if (got) {
        text += got;
        onDelta(got);
      } else {
        const other = textOf(e);
        if (other && !kinds.known.has(type)) {
          spare = other; // some other event carried text: kept in case no delta ever comes
          diag.sample ||= other.slice(0, 150);
        } else if (other && /complet/.test(String(type))) spare ||= other;
        if (!kinds.known.has(type) && !diag.odd.has(type)) {
          diag.odd.add(type);
          console.debug("CHRONOS: unrecognised AI event", String(type).slice(0, 40)); // the name only, never content
        }
      }
    }
    if (!text && spare) {
      text = spare;
      onDelta(spare);
    }
    if (!text && /SAFETY|RECITATION|PROHIBITED|BLOCKLIST|SPII/.test(diag.finish ?? "")) throw fail("blocked", describe(ctx, "200", "finishReason", diag.finish));
    if (!text) throw fail("empty", `route ${ctx.route}, model ${ctx.model}, ${streamFacts(diag)}`.slice(0, 400));
    return { text, usage };
  }

  async function viaGenerateContent({ model, prompt, schema, signal, onDelta, budget, trace }, key, diag) {
    const ctx = { route: "generateContent", model, trace };
    diag.trace = trace;
    diag.ctx = ctx;
    const res = await request(
      `${AI.host}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
      { contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: generationConfig(schema) },
      key, signal, budget, ctx
    );
    diag.http = ctx.http;
    const known = new Set(["", "(unnamed)"]);
    return collect(res, signal, diag, ctx, onDelta, {
      known,
      delta: (e) => {
        if (e.promptFeedback?.blockReason) throw fail("blocked", describe(ctx, "200", "blocked", String(e.promptFeedback.blockReason)));
        const c = e.candidates?.[0];
        if (c?.finishReason) diag.finish = String(c.finishReason);
        // Real chunks also carry empty-text parts that hold only a thoughtSignature: those add nothing.
        return (c?.content?.parts ?? []).map((x) => (typeof x.text === "string" && !x.thought ? x.text : "")).join("");
      },
      usage: (e) => (e.usageMetadata ? { in: e.usageMetadata.promptTokenCount ?? null, out: (e.usageMetadata.candidatesTokenCount ?? 0) + (e.usageMetadata.thoughtsTokenCount ?? 0) } : null),
    });
  }

  /** One small, non-streaming call: nothing to parse as a stream, so nothing to hang on. */
  async function plainCall({ model, signal, budget, trace }, key) {
    const ctx = { route: "generateContent (no stream)", model, trace };
    const prompt = "Reply with the single word: ok";
    const res = await request(`${AI.host}/v1beta/models/${encodeURIComponent(model)}:generateContent`, { contents: [{ role: "user", parts: [{ text: prompt }] }] }, key, signal, budget, ctx);
    let json = null;
    try {
      json = await raceAbort(res.json(), signal);
    } catch (err) {
      if (signal?.aborted) throw err;
    }
    trace?.mark("response body read");
    if (json?.error) complain(json, ctx);
    return { http: ctx.http, route: ctx.route, text: textOf(json).slice(0, 40) };
  }

  /**
   * If Gemini says it is busy (503, 500 and the like) before any text arrived, wait a moment and try once more.
   * That retry spends one of the ask's 2 requests, so with a validation retry the total is still 2.
   */
  async function withBusyRetry(fn, budget, signal, started) {
    try {
      return await fn();
    } catch (err) {
      if (err.kind !== "busy" || started() || budget.left < 1) throw err;
      await raceAbort(new Promise((r) => setTimeout(r, backoffMs)), signal);
      return fn();
    }
  }

  const wrapFacts = (err, diag) => {
    if (err && typeof err === "object" && !err.detail) {
      try {
        err.detail = err.name === "AbortError" ? `route ${diag.ctx?.route ?? "?"}, model ${diag.ctx?.model ?? "?"}, ${streamFacts(diag)}` : "";
      } catch {}
    }
    return err;
  };

  return {
    hasKey: async () => !!(await getKey()),
    async setKey(key) {
      const clean = String(key ?? "").trim();
      if (clean.length < 20 || clean.length > 200 || /\s/.test(clean)) throw new UserError("That does not look like a Gemini key.");
      await storage.set({ [AI.keyStorage]: clean });
    },
    clearKey: () => storage.remove(AI.keyStorage),
    /** A cheap check that the key and model work: one small non-streaming request (a busy answer is retried once). */
    async probe({ model, signal, trace }) {
      const key = await getKey();
      trace?.mark("key read from storage");
      if (!key) throw new UserError("Add your Gemini key in Settings first.");
      const budget = { left: 2 };
      return withBusyRetry(() => plainCall({ model, signal, budget, trace }, key), budget, signal, () => false);
    },
    /**
     * Stream one reply. `budget` ({left}) counts every HTTP request made for one ask, so a route
     * fallback and a validation retry together can never cost more than it allows.
     */
    async stream(args) {
      const key = await getKey();
      args.trace?.mark("key read from storage");
      if (!key) throw new UserError("Add your Gemini key in Settings first.");
      const budget = args.budget ?? { left: 2 };
      let started = false;
      const diag = { http: null, count: 0, names: [], sample: "", ended: false, odd: new Set(), ctx: null, finish: "" };
      const reset = () => Object.assign(diag, { http: null, count: 0, names: [], sample: "", ended: false, finish: "" });
      const onDelta = (t) => {
        started = true;
        args.onDelta(t);
      };
      const withBudget = { ...args, onDelta, budget };
      try {
        return await withBusyRetry(async () => (reset(), viaGenerateContent(withBudget, key, diag)), budget, args.signal, () => started);
      } catch (err) {
        throw wrapFacts(err, diag);
      }
    },
  };
}
