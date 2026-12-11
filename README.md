# CHRONOS: your browser has a memory

A Chrome extension that records how your tabs and windows change, so you can go back.
Everything stays on your computer. Requirements: [docs/REQUIREMENTS.md](docs/REQUIREMENTS.md).

## Load it
1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick this folder.
3. Click the CHRONOS icon to open the side panel.

## Use it
- **Workspaces:** tick open tabs, name them, Create. Then Restore, "What was I doing?" or Replay.
- **Time travel:** drag the slider to a past moment, check the preview, restore it.
- **Checkpoints:** save one, compare it with now, or reopen only the missing tabs. Only the ones you save are listed; none are made automatically.
- **Search:** by words and day.
- **Settings:** pause, exclude sites, allow scroll position.

## Status
| Phase | Contents | State |
|---|---|---|
| 1 | Event log, snapshots, time travel, workspaces | Built |
| 2 | Recap, replay | Built |
| 3 | Checkpoints, branches, compare, rollback | Built (branches are kept but not drawn or labelled) |
| 4 | Sync between laptops | Not built: needs a server and accounts |

## Tests
    python -m http.server 8765 --bind 127.0.0.1

- http://localhost:8765/tests/index.html runs T01-T28 against a simulated browser.
- http://localhost:8765/tests/demo.html shows the panel with a simulated browser.

### Check by hand in real Chrome
1. T31: open several tabs, quit Chrome, reopen. Earlier moments are still in Time travel, and workspaces still follow their tabs.
2. T32: two windows with a pinned tab, a tab group and a scrolled page. Close them, then restore that moment.
3. T33: use the whole panel with the keyboard only.
4. Restore 50 tabs: Chrome stays responsive.

## Layout
`core/` logic, `background.js` Chrome events, `panel/` UI, `tests/` tests.

## Limits
Half-filled forms and logins are not restored. History is kept 30 days; checkpoints you save are kept.
