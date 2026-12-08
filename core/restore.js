import { isRestorable } from "./url.js";

/**
 * Reopen a snapshot in new windows. One bad tab or group never aborts the rest.
 * Returns what was opened, what failed, and scroll positions still to apply.
 */
export async function restoreSnapshot(chrome, snapshot) {
  const report = { windows: 0, tabs: 0, failed: [], scroll: {}, keys: {} };
  let focusId = null;

  for (const win of snapshot.windows) {
    const tabs = win.tabs.filter((t) => isRestorable(t.url));
    if (!tabs.length) continue;

    let created;
    try {
      const props = { focused: false };
      // Bounds and a maximized/minimized state cannot be passed together.
      if (win.state === "normal" && win.bounds) Object.assign(props, win.bounds);
      try {
        created = await chrome.windows.create(props);
      } catch {
        created = await chrome.windows.create({ focused: false }); // e.g. saved on a monitor now unplugged
      }
    } catch (err) {
      report.failed.push(...tabs.map((t) => ({ url: t.url, error: err.message })));
      continue;
    }
    report.windows++;
    const blank = created.tabs?.[0]?.id;

    // Pinned tabs must come first in a window.
    const ordered = [...tabs].sort((a, b) => Number(b.pinned) - Number(a.pinned));
    const members = new Map();
    let activeId = null;
    let opened = 0;
    for (const tab of ordered) {
      try {
        const t = await chrome.tabs.create({ windowId: created.id, url: tab.url, pinned: tab.pinned, active: false });
        opened++;
        report.tabs++;
        if (tab.active) activeId = t.id;
        if (tab.key) report.keys[t.id] = tab.key;
        if (tab.group !== null && !tab.pinned) {
          if (!members.has(tab.group)) members.set(tab.group, []);
          members.get(tab.group).push(t.id);
        }
        if (tab.scrollY > 0) report.scroll[t.id] = { url: tab.url, y: tab.scrollY };
      } catch (err) {
        report.failed.push({ url: tab.url, error: err.message });
      }
    }

    // Keep the placeholder if nothing opened, otherwise Chrome closes the window.
    if (opened && blank !== undefined) await chrome.tabs.remove(blank).catch(() => {});
    if (activeId !== null) await chrome.tabs.update(activeId, { active: true }).catch(() => {});

    for (const [key, tabIds] of members) {
      const meta = win.groups[key];
      if (!meta) continue;
      try {
        const groupId = await chrome.tabs.group({ tabIds, createProperties: { windowId: created.id } });
        await chrome.tabGroups.update(groupId, { title: meta.title, color: meta.color, collapsed: meta.collapsed });
      } catch (err) {
        report.failed.push({ url: `group:${meta.title}`, error: err.message });
      }
    }

    if (win.state !== "normal") await chrome.windows.update(created.id, { state: win.state }).catch(() => {});
    if (win.focused || focusId === null) focusId = created.id;
  }

  if (focusId !== null) await chrome.windows.update(focusId, { focused: true }).catch(() => {});
  return report;
}
