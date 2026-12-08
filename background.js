import { createApp } from "./core/app.js";
import { idbDb } from "./core/db.js";

const app = createApp(chrome, idbDb());

// Coalesce bursts: many events in a moment become one pass over the browser.
let timer = null;
const record = () => {
  timer ??= setTimeout(() => {
    timer = null;
    app.sync().catch((e) => console.warn("CHRONOS: recording failed", e));
  }, 250);
};

// Listeners are registered at top level so they wake the service worker.
const { tabs, windows, tabGroups } = chrome;
tabs.onCreated.addListener(record);
tabs.onActivated.addListener(record);
tabs.onMoved.addListener(record);
tabs.onAttached.addListener(record);
tabs.onReplaced.addListener(record);
// A closing window is recorded once, by windows.onRemoved.
tabs.onRemoved.addListener((id, info) => info.isWindowClosing || record());
tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.status === "complete") app.applyScroll(tabId, tab.url);
  if (change.status === "complete" || change.url || change.title || change.pinned !== undefined || change.groupId !== undefined) {
    record();
  }
});
windows.onCreated.addListener(record);
windows.onRemoved.addListener(record);
tabGroups.onCreated.addListener(record);
tabGroups.onUpdated.addListener(record);
tabGroups.onRemoved.addListener(record);

const schedule = () => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  chrome.alarms.create("tick", { periodInMinutes: 1 });
  chrome.alarms.create("prune", { periodInMinutes: 24 * 60 });
  record();
};
chrome.runtime.onInstalled.addListener(schedule);
chrome.runtime.onStartup.addListener(schedule);
chrome.alarms.onAlarm.addListener((a) => (a.name === "prune" ? app.prune() : record()));

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  app.handle(message).then(sendResponse);
  return true; // reply is asynchronous
});
