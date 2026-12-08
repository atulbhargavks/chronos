# CHRONOS: Requirements

**Status:** DRAFT, awaiting approval. No implementation until approved.
**Date:** 2026-12-07
**Source:** screen recording `IMG_1304.mov` (visuals only; audio not reviewed).

Tags: **[V]** stated in the video. **[P]** proposed here, needs your agreement.

---

## 1. Purpose

> "Your browser has a memory." [V]

A time-aware workspace that remembers not just tabs, but browsing context, work sessions
and the state of the digital workspace. You should never lose work because you closed a
window, restarted the computer or moved to another task. [V]

Quality bar: build it as a product that could become a company, not a college assignment. [V]

**Primary scenario [V]:** On Monday you open 5 Claude Code tabs, 3 work project tabs,
4 product research tabs and 2 documentation pages. You work two hours and close
everything. On Wednesday you ask for Monday's Claude Code research, and only that
workspace is restored.

## 2. Terms

| Term | Meaning |
|---|---|
| Event | One recorded change in the browser, such as a tab closing |
| Snapshot | The full state (windows, tabs, groups) at one moment |
| Workspace | A named set of tabs belonging to one piece of work |
| Checkpoint | A snapshot you can name and return to; never auto-deleted [P] |
| Branch | A new line of history that starts when you restore an older state and keep working |

## 3. Product parts

1. **Chrome extension (core):** captures events, saves snapshots, restores, provides the UI. [V]
2. **Backend / intelligence layer:** stores synced workspaces, manages event history,
   processes snapshots. The rest of its description was cut off in the video. [V]
3. **Third part:** not visible in the video. **Open question Q2.**

## 4. Functional requirements

### F1. Time travel (Phase 1)
| ID | Requirement |
|---|---|
| F1.1 | Record: tab created, closed, navigated, moved, activated; window created; tab group changed [V] |
| F1.2 | Also record: window closed, tab pinned or unpinned, tab moved between windows [P] |
| F1.3 | Take periodic snapshots automatically, not only on a button press [V] |
| F1.4 | Show a timeline the user can move along [V] |
| F1.5 | Rebuild the state at any chosen time from the nearest snapshot plus later events [V] |
| F1.6 | Preview a past state before restoring it [P] |
| F1.7 | Restore into new windows; never close or replace what is open [P] |

**Done when:** for any minute in the retained history, the rebuilt tab list, order,
windows and groups match what was open then.

### F2. Workspaces (Phase 1)
| ID | Requirement |
|---|---|
| F2.1 | Create, rename and delete workspaces by hand [V] |
| F2.2 | Add tabs or tab groups to a workspace [P] |
| F2.3 | Remember which tabs belonged to which workspace and when each was last used [V] |
| F2.4 | Restore one workspace without restoring the rest of the browser [V] |
| F2.5 | Tabs in no workspace go to "Unsorted" [P] |
| F2.6 | Later: optional automatic grouping by domain patterns and light classification [V] |

**Done when:** the primary scenario in section 1 works end to end.

### F3. "What was I doing?" (Phase 2)
| ID | Requirement |
|---|---|
| F3.1 | Clicking a workspace shows last activity time and a short recap [V] |
| F3.2 | Recap lists pages visited, tabs opened, switching between pages, last active page [V] |
| F3.3 | Built from event data and fixed templates [V] |
| F3.4 | Must separate observed activity from inferred intent; never claim to know what the user was thinking [V] |
| F3.5 | Optional later: AI-written summary, off by default [V: optional AI; P: off by default] |

**Done when:** every sentence in a recap can be traced to recorded events.

### F4. Workspace replay (Phase 2)
| ID | Requirement |
|---|---|
| F4.1 | Replay how a workspace changed: tabs opening, switching, closing [V] |
| F4.2 | Rebuild from events; no screen recording is stored [V] |
| F4.3 | Play, pause, scrub and change speed; skip idle gaps [P] |
| F4.4 | "Restore from here" at any point in the replay [P] |

### F5. Undo universe (Phase 3)
| ID | Requirement |
|---|---|
| F5.1 | Checkpoints and restore points [V] |
| F5.2 | Branches [V] |
| F5.3 | Compare two browser states: added, removed, moved [V] |
| F5.4 | Roll back unwanted changes, such as 10 tabs closed by accident [V] |
| F5.5 | Keep the branching model simple; not a complicated copy of browser history [V] |
| F5.6 | Auto-checkpoint before any restore and before a mass close [P] |

### F6. Cross-device recovery (Phase 4)
| ID | Requirement |
|---|---|
| F6.1 | Open on a second laptop the same workspace researched on the first [V] |
| F6.2 | Sign-in required; data encrypted in transit and at rest [P] |
| F6.3 | Sync is opt-in, per workspace [P] |
| F6.4 | Works offline and syncs when back online [P] |
| F6.5 | Deleting a workspace or account removes it from the server [P] |

### F7. Seventh capability
The video says there are seven and shows six. **Open question Q1.**

## 5. Non-functional requirements [P]

| ID | Area | Target |
|---|---|---|
| N1 | Privacy | All data stays on the device until sync is switched on |
| N2 | Privacy | Incognito is never recorded; user can exclude sites and pause recording |
| N3 | Security | Page titles and URLs are treated as untrusted; only safe URL types are reopened |
| N4 | Reliability | No data loss when Chrome stops the background worker or crashes (at most the last 5 seconds) |
| N5 | Performance | Event handling under 50 ms; timeline opens under 1 s with 30 days of history |
| N6 | Performance | Restoring 50 tabs does not freeze the browser |
| N7 | Storage | Default retention 30 days; old events compacted into snapshots; checkpoints kept |
| N8 | Permissions | Site access is optional and only needed for scroll position |
| N9 | Accessibility | All actions usable by keyboard |

## 6. Data model [P]

```
Event      { id, time, type, windowId, tabId, data, workspaceId?, deviceId }
Snapshot   { id, time, windows[ { tabs[], groups[] } ], branchId }
Workspace  { id, name, tabKeys[], createdAt, lastUsedAt }
Checkpoint { id, snapshotId, name, auto }
Branch     { id, parentBranchId, fromSnapshotId }
```

Chrome tab and window IDs change after a restart, so each tab also gets its own stable key.
Local storage would use IndexedDB, which suits a large event log.

## 7. Edge cases

| ID | Case | Expected behaviour |
|---|---|---|
| E1 | Chrome or computer crashes | History intact up to the last write |
| E2 | Background worker stopped by Chrome | Resumes without losing or duplicating events |
| E3 | Tab and window IDs change after restart | Tabs are matched to their earlier history |
| E4 | Closing a whole window or the whole browser | Recorded as one action; state before it is recoverable |
| E5 | Chrome restores tabs itself at startup | Not counted as dozens of new tabs |
| E6 | Redirect chains and rapid reloads | One navigation recorded |
| E7 | Single-page apps changing URL without reload | New page recorded |
| E8 | `chrome://`, extension and `file://` pages | Skipped or marked as not restorable, without errors |
| E9 | Incognito window | Nothing recorded |
| E10 | Discarded or sleeping tabs | Kept with last known title and URL |
| E11 | Hundreds of tabs | Stays responsive; restore runs in batches |
| E12 | Restore saved on a monitor now unplugged | Window opens on screen |
| E13 | One tab or group fails to restore | Others still restore; failures listed |
| E14 | Page needs login or redirects | Tab opens; scroll is not applied to the wrong page |
| E15 | Restore clicked twice | No duplicate windows |
| E16 | Storage full | Oldest automatic data removed first; checkpoints kept; user told |
| E17 | Corrupt or newer-version data | Not overwritten; clear message |
| E18 | System clock or time zone changes | Event order stays correct |
| E19 | Same tab in two workspaces | Allowed; restoring one does not affect the other |
| E20 | Workspace deleted | History stays; it can be undone for a short time |
| E21 | URLs containing tokens or secrets | Sensitive parameters removed before storage |
| E22 | Two devices edit the same workspace offline | Both kept as branches; nothing silently overwritten |
| E23 | Time with no activity | Recap says so; nothing invented |

**Known limits:** half-filled forms, login state and page content that has since changed
cannot be restored reliably.

## 8. Test cases

Levels: **U** unit (pure logic), **I** integration (fake Chrome), **M** manual in real Chrome.

| ID | Level | Test | Expected result | Covers |
|---|---|---|---|---|
| T01 | U | Apply each event type to a state | State changes correctly | F1.1, F1.2 |
| T02 | U | Rebuild a state from snapshot plus events | Equals the live state at that time | F1.5 |
| T03 | U | Rebuild at a time before any data | Empty state, no error | F1.5 |
| T04 | U | Random 1,000-event sequence, rebuilt at random times | Always matches a reference copy | F1.5 |
| T05 | I | Kill and restart the worker mid-stream | No lost or duplicate events | E1, E2, N4 |
| T06 | I | Restart with new tab IDs | Tabs keep their history | E3, E5 |
| T07 | I | Close a window of 10 tabs | One action; all 10 recoverable | E4, F5.4 |
| T08 | U | Redirect chain; SPA route change | One entry; new entry | E6, E7 |
| T09 | I | Incognito and internal pages | Nothing recorded; no errors | N2, E8, E9 |
| T10 | I | Restore a preview-selected time | New windows; current ones untouched | F1.6, F1.7 |
| T11 | I | Create, rename, delete, undo delete workspace | Correct each step | F2.1, E20 |
| T12 | I | Primary scenario: 14 tabs, restore Claude Code only | Exactly 5 tabs open | F2.3, F2.4 |
| T13 | I | Shared tab in two workspaces | Each restores independently | E19 |
| T14 | I | Failing tab, failing group, off-screen window | Partial restore with report | E12, E13 |
| T15 | I | Double-click restore | One restore | E15 |
| T16 | I | Redirect to login during restore | No scroll applied | E14 |
| T17 | U | Recap from a known event list | Exact expected sentences | F3.1-F3.3, E23 |
| T18 | U | Recap wording check | No claims about intent | F3.4 |
| T19 | U | Replay steps | Same order and final state as history | F4.1, F4.2 |
| T20 | U | Compare two states | Correct added, removed, moved | F5.3 |
| T21 | U | Restore checkpoint, keep working | New branch; original unchanged | F5.1, F5.2 |
| T22 | I | Mass close, then roll back | All tabs return | F5.4, F5.6 |
| T23 | I | Fill storage to quota | Old auto data removed; checkpoints kept | E16, N7 |
| T24 | U | Load corrupt and newer-version data | Refused safely | E17 |
| T25 | U | Clock jumps back; time zone change | Order preserved | E18 |
| T26 | U | Unsafe URL types and secret parameters | Blocked or removed | N3, E21 |
| T27 | I | Pause recording; excluded site | Nothing recorded | N2 |
| T28 | I | Load test: 500 tabs, 100,000 events | Meets N5 and N6 | E11 |
| T29 | I | Sync between two fake devices, with offline edits | Converges; conflicts become branches | F6.1, F6.4, E22 |
| T30 | I | Sync off, then delete account | Nothing sent; server data removed | N1, F6.3, F6.5 |
| T31 | M | Real restart and crash of Chrome | History intact | E1, E5 |
| T32 | M | Restore two windows with pins, groups, scroll | Matches original | F1.7, N8 |
| T33 | M | Whole UI by keyboard | All actions reachable | N9 |

## 9. Phases

| Phase | Contents | Exit criteria |
|---|---|---|
| 1 | Event log, snapshots, timeline, workspaces | T01-T16, T23-T28, T31-T32 pass |
| 2 | Recap, replay | T17-T19 pass |
| 3 | Checkpoints, branches, compare, rollback | T20-T22 pass |
| 4 | Backend and sync | T29-T30 pass |

T33 runs at the end of every phase.

## 10. Out of scope (for now) [P]
Screen recording, saving page contents, browsers other than Chrome, mobile, team sharing.

## 11. Existing code
The code now in this folder was written before these requirements and is **not approved**.
It saves snapshots only, with no event log. Expect to rework most of it.

## 12. Open questions

| ID | Question | Assumption if unanswered |
|---|---|---|
| Q1 | What is the seventh capability? | Left out |
| Q2 | What is the third product part? | Left out |
| Q3 | "Take me back to Monday's research": search with filters, or full sentences using AI? | Search with filters |
| Q4 | Is there a deadline or grading checklist? | None |
| Q5 | Which phases must be delivered? | Phases 1 and 2 first |
