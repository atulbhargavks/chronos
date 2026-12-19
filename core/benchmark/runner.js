import { AI } from "../aiconfig.js";
import { UserError, mask } from "../errors.js";
import { check } from "../validate.js";
import { runValidated } from "../aischemas.js";
import { PRODUCT } from "../aifeatures.js";
import { TASKS, buildTask, schemaFor, score } from "./tasks.js";
import { toMarkdown, tableRows } from "./metrics.js";

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (!ms || signal?.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });

/**
 * One task on one model, through the product's own prompt, schema and checks (validate, one retry with the
 * exact error, at most 2 requests). A task that errors becomes a failed row with its kind; the run goes on.
 */
export async function runOne({ client, model, task, signal, clock, waits }) {
  const { items, prompt } = buildTask(task, PRODUCT.prompts);
  const schema = schemaFor(task, PRODUCT.SCHEMAS);
  const ids = new Set(items.map((x) => x.id));
  const validate = (value) => check(value, schema) || PRODUCT.semantic[task.kind](value, ids);
  const firstMs = waits?.first?.(model) ?? AI.models.find((m) => m.id === model)?.firstMs ?? AI.customFirstMs;
  const idleMs = waits?.idle ?? 30_000;

  const control = new AbortController();
  const stop = () => control.abort();
  if (signal?.aborted) stop();
  signal?.addEventListener("abort", stop, { once: true });
  let timedOut = false;
  let timer = null;
  const quiet = (ms) => {
    clearTimeout(timer);
    timer = setTimeout(() => ((timedOut = true), control.abort()), ms);
  };
  const row = { task: task.id, kind: task.kind, hard: task.hard, model, success: false, validFirst: false, validAfterRetry: false, retried: false, failure: "", reasons: [], ttftMs: null, totalMs: 0, tokensIn: null, tokensOut: null, top1: false, usageMissing: false, lastRaw: "" };
  const t0 = clock();
  const attempts = [];
  try {
    const r = await runValidated(client, { model, prompt, schema, validate }, {
      signal: control.signal, clock, attempts, budget: { left: 2 },
      onAttempt: () => quiet(firstMs),
      onDelta: () => quiet(idleMs),
    });
    row.usageMissing = attempts.length > 0 && r.tokens.in === null && r.tokens.out === null;
    Object.assign(row, { validFirst: r.firstTryValid, validAfterRetry: r.valid, retried: r.retried, ttftMs: r.latency.ttftMs, totalMs: r.latency.totalMs, tokensIn: r.tokens.in, tokensOut: r.tokens.out });
    if (r.valid) {
      const s = score(task, r.value);
      row.success = s.success;
      row.top1 = !!s.top1;
      row.reasons = s.reasons;
      if (!s.success) row.failure = "wrong";
    } else {
      row.failure = "invalid";
      row.reasons = [attempts.at(-1)?.verdict ?? ""];
    }
  } catch (err) {
    if (signal?.aborted) throw err; // the whole run was cancelled
    row.totalMs = Math.round(clock() - t0);
    row.retried = attempts.length > 1;
    row.failure = timedOut || err?.name === "AbortError" ? "timeout" : ["busy", "quota", "network"].includes(err?.kind) ? err.kind : "other";
    row.reasons = [row.failure === "timeout" ? "timeout" : mask(err instanceof UserError ? err.message : "unexpected error")];
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    row.lastRaw = String(attempts.at(-1)?.raw ?? "").slice(0, 1500); // model output only
  }
  return row;
}

/** Done rows → the set of "task|model" already finished. */
const doneKeys = (rows) => new Set(rows.map((r) => `${r.task}|${r.model}`));
/** The schedule: task 1 on A, task 1 on B, task 2 on A, … so a busy spell hits both models alike. */
const schedule = (tasks, models) => tasks.flatMap((task) => models.map((model) => ({ task, model })));

/**
 * The benchmark: the 12 tasks, alternating model A and model B, one request flow at a time, with a pause between.
 * It sends only the made-up fixture. It does not read browsing history, Test mode, the pause setting or consent.
 * It runs in the worker with its own keep-alive and heartbeat, so it does not depend on the panel being open.
 */
export function createBenchmark({ ai, db, clock = () => performance.now(), now = () => Date.now(), pauseMs = AI.benchmarkPauseMs, waits, tasks = TASKS, keepAlive = () => {}, heartbeatMs = 20_000, staleMs = 60_000 }) {
  let live = null; // { control, promise } while a run is going in this worker; set before anything is awaited
  const KEY = "benchmark";
  const load = async () => (await db.get("meta", KEY)) ?? null;
  const store = (state) => db.commit([{ store: "meta", put: { id: KEY, ...state } }]);
  const view = (saved, state) => ({ ...saved, state, live: !!live, table: tableRows(saved).map((r) => ({ model: r.model, label: r.label, cells: r.cells })), markdown: toMarkdown(saved), total: tasks.length * saved.models.length });

  async function status() {
    const saved = await load();
    if (!saved) return { state: "none", tasks: tasks.length, requests: tasks.length * 2 };
    // "running" with nothing running here: the worker died. Interrupted only once the heartbeat has gone quiet.
    let state = saved.state;
    if (state === "running" && !live) state = now() - (saved.heartbeat ?? 0) > staleMs ? "interrupted" : "running";
    return view(saved, state);
  }

  async function ensureReady() {
    if (!ai) throw new UserError("AI is not available here.");
    const settings = await db.get("meta", "aiSettings");
    if (!settings?.on) throw new UserError("Turn AI on in Settings first.");
    if (!(await ai.hasKey())) throw new UserError("Add your Gemini key first.");
  }

  /** Go through every task not yet done, in the alternating order. */
  function launch(initial) {
    const control = new AbortController();
    let state = initial;
    const save = async (patch) => store((state = { ...state, ...patch, heartbeat: now() }));
    const beat = setInterval(() => {
      try {
        keepAlive(); // any extension API call resets the worker's idle timer
      } catch {}
      save({}).catch(() => {});
    }, heartbeatMs);
    const promise = (async () => {
      try {
        const done = doneKeys(state.rows);
        for (const { task, model } of schedule(tasks, state.models)) {
          if (done.has(`${task.id}|${model}`)) continue;
          if (control.signal.aborted) throw new DOMException("Aborted", "AbortError");
          await save({ state: "running", progress: { model, done: state.rows.length, total: tasks.length * state.models.length, task: task.id } });
          const row = await runOne({ client: ai, model, task, signal: control.signal, clock, waits });
          await save({ rows: [...state.rows, row] });
          await sleep(pauseMs, control.signal);
        }
        await save({ state: "done", finishedAt: now(), progress: { ...state.progress, done: state.rows.length } });
      } catch (err) {
        await save({ state: control.signal.aborted ? "cancelled" : "failed", finishedAt: now() }).catch(() => {});
        if (!control.signal.aborted) console.error("CHRONOS: benchmark stopped:", mask(err?.stack ?? err));
      } finally {
        clearInterval(beat);
        live = null;
      }
    })();
    return { control, promise };
  }

  async function start(m) {
    if (live) throw new UserError("A benchmark is already running.");
    live = { control: null, promise: null }; // taken now, before any await, so a second click cannot start another
    try {
      await ensureReady();
      const models = [m.a, m.b];
      if (models.some((id) => !AI.models.some((x) => x.id === id))) throw new UserError("Choose two of the listed models.");
      if (models[0] === models[1]) throw new UserError("Choose two different models.");
      const initial = { state: "running", models, startedAt: now(), finishedAt: null, heartbeat: now(), progress: { model: models[0], done: 0, total: tasks.length * 2 }, rows: [] };
      await store(initial);
      live = launch(initial);
    } catch (err) {
      live = null;
      throw err;
    }
    return status();
  }

  async function resume() {
    if (live) throw new UserError("A benchmark is already running.");
    live = { control: null, promise: null };
    try {
      await ensureReady();
      const saved = await load();
      if (!saved || saved.state === "done" || saved.state === "none") throw new UserError("There is no unfinished benchmark to resume.");
      if (saved.state === "cancelled") throw new UserError("That run was cancelled. Start a new one.");
      live = launch({ ...saved, state: "running", finishedAt: null, heartbeat: now() });
    } catch (err) {
      live = null;
      throw err;
    }
    return status();
  }

  return {
    // exposed for tests: resolves when the current run has finished
    idle: () => live?.promise ?? Promise.resolve(),
    handlers: {
      benchStart: start,
      benchResume: resume,
      benchStatus: status,
      async benchCancel() {
        live?.control?.abort();
        await live?.promise;
        return status();
      },
    },
  };
}
