// Everything about the model service in one place, so a change needs one edit.
export const AI = {
  // `price` is list price in dollars per million tokens {in, out} (output includes thinking tokens); null means
  // unknown, and the benchmark then shows cost as "unknown". Source: Google's Gemini API pricing page,
  // https://aistudio.google.com/docs/pricing, read on 2026-12-18. gemini-3.8-flash's list price rises to 0.75 -> 1.50 in / 3.75 -> 7.50 out on 2027-01-01.
  // On the free tier the real cost is $0; the benchmark shows an estimate at list price.
  // `firstMs` is how long to wait for the first words. Lite answers in about a second; the others can take a minute.
  models: [
    { id: "gemini-3.1-flash-lite", label: "Flash-Lite (fast, small)", firstMs: 30_000, price: { in: 0.25, out: 1.5 } },
    { id: "gemini-flash-latest", label: "Flash (smarter, slower)", firstMs: 75_000, price: null },
    { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", firstMs: 75_000, price: { in: 0.75, out: 3.75 } },
    { id: "gemini-3.1-pro-preview", label: "Pro (needs billing)", firstMs: 75_000, price: { in: 2, out: 12 } },
  ],
  // "gemini-flash-latest" is an alias; the pricing page does not list it, so its price stays null (unknown).
  defaultModel: "gemini-3.1-flash-lite",
  customFirstMs: 75_000,
  testMs: 60_000, // Test key gives up after this
  slowMs: 15_000, // a Test key that succeeds after this says the model is slow today
  host: "https://generativelanguage.googleapis.com",
  thinkingLevel: null, // e.g. "low" to cut latency; unverified field name for generateContent, so off,
  keyStorage: "geminiKey",
  maxItems: 300,
  titleChars: 120,
  maxQuestion: 500,
  logLimit: 200,
  benchmarkPauseMs: 1500, // between benchmark calls, to stay clear of rate limits
  benchmarkModels: ["gemini-3.1-flash-lite", "gemini-flash-latest"],
};
