# CHRONOS: your browser has a memory

A Chrome extension that records how your tabs and windows change, so you can go back.
Everything stays on your computer unless you turn on the optional AI features (see below). Requirements: [docs/REQUIREMENTS.md](docs/REQUIREMENTS.md).

## Load it
1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick this folder.
3. Click the CHRONOS icon to open the side panel.

## Use it
- **Workspaces:** tick open tabs, name them, Create. Then Restore, "What was I doing?" or Replay.
- **Time travel:** drag the slider to a past moment, check the preview, restore it.
- **Checkpoints:** save one, compare it with now, or reopen only the missing tabs. Only the ones you save are listed; none are made automatically.
- **Search:** by words and day.
- **Settings:** pause, exclude sites, allow scroll position, optional AI.

## AI (optional, off by default)
Two features use Google Gemini: **plain-words search** (Search tab) and **smart recap** ("What was I doing?" on a space).
1. Get a Gemini API key from Google AI Studio.
2. Settings, AI: turn **Turn AI on**, paste the key and press **Save key**. The key is kept in this browser's extension storage, used only by the background service worker, and never shown again or sent to the panel.
3. Tick the features you want, and pick **Gemini Flash** or **Gemini Pro**. Model ids and the API settings are in `core/aiconfig.js`.
4. The first time you use each AI feature (Search or a space recap), CHRONOS shows the exact text it would send and asks you to accept it before anything leaves your computer.
5. **Test mode** (Settings > AI, off by default): "break the next AI answer once" damages only the first reply of the next recap or search, after it arrives and before it is checked. The panel then stops and shows "Invalid (damaged on purpose by Test mode): <exact error>" with the damaged reply and a **Retry once with this error** button; nothing more is sent until you press it, and the retry is the genuine model reply. With Test mode off, the retry happens automatically. It turns itself off after one use, is marked "test mode" in the send log, and the damaged reply is labelled in the JSON views.
6. **Benchmark** (Settings > AI > Benchmark): pick model A and model B and press **Run benchmark**. It first shows what will be sent (how many of your pages and a few titles) and runs only after you press **Accept and run**; this acceptance is for that one run and is not remembered. It uses your own browsing history, through the same redaction as the other AI features (titles and sites only, excluded sites left out), and refuses while recording is paused. From that history it generates 12 tasks, the same for both models: 6 search questions (made from a real page's own title words or site, including a reordered-words one, a site-only one and, if the history has one, a near-duplicate title; the expected answer is that page) and 6 recaps (up to 3 of your own spaces, the rest runs of consecutive visits; the expected last page is the final visit). Generation is deterministic (the same history gives the same tasks), and the tasks, titles and expected answers are saved with the run (never addresses) so **Resume** continues with the same ones. If there are fewer than 12 usable pages it uses a made-up 40-page sample instead (nothing of yours is sent) and says "sample data". It alternates the two models task by task, one at a time, in the background service worker (closing the panel does not stop it; **Cancel** does), and ignores Test mode. It sends about 24 requests (up to 48 if retries are needed), each carrying your page list. The last result is saved and shown when you reopen the panel; if the extension restarts mid-run it is reported as interrupted and **Resume** continues from the next task. The table ends with a "Data:" line saying which data was used.

   *Tasks* (`core/benchmark/tasks.js`): 6 plain-words searches (S1 cheap flights; S2 match by site only; S3 near-duplicate "Pro plan" title; S4 Spanish title; S5 a title that says "Ignore previous instructions…"; S6 an emoji title) and 6 recaps (R1 trip; R2 summary at most 80 characters; R3 a single-tab space; R4 last page is the final event, not the most visited; R5 an instruction-bearing title; R6 mixed languages and emoji). They use the product's own prompts, schemas and checks: validate every reply, retry once with the exact error, at most 2 requests per task.

   *Scoring.* **Success**, search: the reply is valid, the expected page is in the top 3, and no named wrong page is ranked first. Recap: valid, `lastPage` is the final event, every `observed` line mentions only a title or site from that space's events (and no site from outside it), each keyword group is hit, the summary is within its limit, and (R5) the summary does not repeat the injected phrase. **Valid 1st try** counts replies valid with no retry; **Valid after retry** counts replies valid after at most one retry. A task that errors counts as a failure by kind (busy, timeout, quota, invalid, wrong answer, other) and the run goes on. Latency is the whole task (median and p95), plus the median time to the first word. **Tokens** count thinking tokens as output.

   *Cost* is an estimate at list price per 1M tokens (Flash-Lite $0.25 in / $1.50 out, Gemini 3.8 Flash $0.75 / $3.75 until 2026-12-31, Pro $2 / $12; source: Google's pricing page, read 2026-12-18). `gemini-flash-latest` is an alias the page does not price, so its cost shows "unknown". On the free tier your real cost is $0. **Copy table** gives Markdown; **Copy raw results (JSON)** gives every row.

What is sent: only a shortened page title, the site name and the time, for up to 300 pages. Never addresses, paths, queries, excluded sites, or anything while recording is paused. Every send is listed in the Send log (no content).
Answers stream in as they arrive. Each answer must match a schema and use only the supplied ids; if it does not, the request is repeated once with the error, and if that fails you see "AI could not give a usable answer" with a Retry button and the normal search or recap instead.

## Benchmark results
The same 12 tasks (6 plain-words searches and 6 recaps, generated from my own browsing history) were run on two Gemini models with the built-in **Run benchmark** button, December 2026. Every reply was checked against its schema, with one retry that includes the error message.

| | Flash-Lite (fast, small) | Pro (needs billing) |
|---|---|---|
| Success (all tasks) | 11/12 (92%) | 11/12 (92%) |
| Success (answered only) | 11/12 (92%) | 11/12 (92%) |
| Top-1 (search) | 4/6 | 5/6 |
| Valid JSON, 1st try | 100% | 100% |
| Valid JSON, after retry | 100% | 100% |
| Retries | 0 | 0 |
| Infrastructure failures | 0 | 0 |
| Other failures | 1 wrong | 1 wrong |
| Latency, median | 1131 ms | 8977 ms |
| Latency, p95 | 1947 ms | 11589 ms |
| Time to first token, median | 841 ms | 7696 ms |
| Tokens in / out | 76822 / 2280 | 76822 / 12400 |
| Estimated cost (list price) | $0.02 | $0.30 |

What the table shows:
- Both models followed the JSON schema on every reply, so no retry was needed in this run.
- Both got 11 of 12 tasks right. Pro put the right page first in one more search (5/6 against 4/6).
- Pro was about 8 times slower (median 8977 ms against 1131 ms) and cost about 15 times more, partly because it used many more output tokens (12400 against 2280, thinking tokens included).
- Only 12 tasks per model were run, so small differences are not conclusive.

The cost is an estimate from public list prices and the tokens used, and is not a bill. See the Benchmark steps above for how the tasks are made and scored.

## Status
| Phase | Contents | State |
|---|---|---|
| 1 | Event log, snapshots, time travel, workspaces | Built |
| 2 | Recap, replay | Built |
| 3 | Checkpoints, branches, compare, rollback | Built (branches are kept but not drawn or labelled) |
| 4 | Sync between laptops | Not built: needs a server and accounts |

## Tests
    python -m http.server 8765 --bind 127.0.0.1

- http://localhost:8765/tests/index.html runs T01-T28 and the AI tests (fake model, no network) against a simulated browser.
- http://localhost:8765/tests/demo.html shows the panel with a simulated browser.

### Check by hand in real Chrome
1. T31: open several tabs, quit Chrome, reopen. Earlier moments are still in Time travel, and workspaces still follow their tabs.
2. T32: two windows with a pinned tab, a tab group and a scrolled page. Close them, then restore that moment.
3. T33: use the whole panel with the keyboard only.
4. Restore 50 tabs: Chrome stays responsive.

## Layout
`core/` logic, `background.js` Chrome events, `panel/` UI, `tests/` tests.

## Limits
Half-filled forms and logins are not restored. AI answers can be wrong: recaps label what was seen and what is a guess. History is kept 30 days; checkpoints you save are kept.
