const PING_MS = 10_000;

/**
 * Serve AI requests over a long-lived port: the panel sends {type:"run"} or {type:"abort"},
 * and gets start / delta / retry / done / error / cancelled messages back. While a request runs,
 * a small {type:"ping"} goes out every few seconds, which keeps the service worker awake through a
 * long wait and lets the panel tell a quiet model from a lost connection. If the panel goes
 * away the request is aborted, so the model call stops.
 */
export function servePort(app, port, { pingMs = PING_MS } = {}) {
  let control = null;
  let beat = null;
  const stop = () => {
    clearInterval(beat);
    beat = null;
    control?.abort();
  };
  const post = (message) => {
    try {
      port.postMessage(message);
    } catch {
      stop(); // the panel is gone
    }
  };
  port.onMessage.addListener(async (m) => {
    if (m?.type === "abort") return control?.abort();
    if (m?.type !== "run" || control) return;
    control = new AbortController();
    beat = setInterval(() => post({ type: "ping" }), pingMs);
    try {
      await app.ai.run(m, { send: (event) => port.postMessage(event), signal: control.signal });
    } finally {
      clearInterval(beat);
      beat = null;
      control = null;
    }
  });
  port.onDisconnect.addListener(stop);
}
