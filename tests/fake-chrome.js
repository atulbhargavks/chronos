/** A small working browser model standing in for `chrome`. */
export function fakeChrome() {
  let nextId = 1;
  const windows = [];
  const groups = [];
  const session = {};
  const fail = { urls: new Set(), bounds: false, group: false };
  const scrolled = [];
  const tabById = (id) => windows.flatMap((w) => w.tabs).find((t) => t.id === id);
  const winOf = (id) => windows.find((w) => w.tabs.some((t) => t.id === id));
  const reindex = (w) => w.tabs.forEach((t, i) => (t.index = i));

  function addWindow(props = {}) {
    const w = { id: nextId++, type: "normal", state: "normal", left: 0, top: 0, width: 1000, height: 700, tabs: [], ...props };
    windows.push(w);
    return w;
  }
  function addTab(w, url, props = {}, at = w.tabs.length) {
    const tab = { id: nextId++, url, title: url, pinned: false, active: !w.tabs.length, groupId: -1, status: "complete", ...props };
    w.tabs.splice(at, 0, tab);
    reindex(w);
    return tab;
  }
  function close(id) {
    const w = winOf(id);
    if (!w) return;
    w.tabs = w.tabs.filter((t) => t.id !== id);
    reindex(w);
    if (!w.tabs.length) windows.splice(windows.indexOf(w), 1);
  }
  const activate = (id) => winOf(id)?.tabs.forEach((t) => (t.active = t.id === id));

  const chrome = {
    storage: {
      session: {
        get: async (k) => (k in session ? { [k]: structuredClone(session[k]) } : {}),
        set: async (o) => Object.assign(session, structuredClone(o)),
      },
    },
    windows: {
      getAll: async () => structuredClone(windows),
      create: async (props) => {
        if (fail.bounds && props.left !== undefined) throw new Error("Invalid value for bounds");
        const w = addWindow();
        addTab(w, "chrome://newtab/");
        return structuredClone(w);
      },
      update: async () => {},
    },
    tabs: {
      create: async ({ windowId, url, pinned }) => {
        if (fail.urls.has(url)) throw new Error("Cannot open URL");
        return structuredClone(addTab(windows.find((w) => w.id === windowId), url, { pinned, active: false }));
      },
      get: async (id) => structuredClone(tabById(id)),
      remove: async (id) => close(id),
      update: async (id, p) => {
        if (p.active) activate(id);
      },
      group: async ({ tabIds }) => {
        if (fail.group) throw new Error("Grouping failed");
        const id = nextId++;
        groups.push({ id, title: "", color: "grey", collapsed: false });
        for (const t of tabIds) tabById(t).groupId = id;
        return id;
      },
    },
    tabGroups: {
      query: async () => structuredClone(groups),
      update: async (id, p) => Object.assign(groups.find((g) => g.id === id), p),
    },
    scripting: {
      executeScript: async ({ target, args }) => {
        if (args) scrolled.push({ tabId: target.tabId, y: args[0] });
        return [{ result: tabById(target.tabId)?.scrollY ?? 0 }];
      },
    },
  };

  return {
    chrome, windows, fail, scrolled, addWindow, addTab, close, activate,
    open: (...urls) => {
      const w = addWindow();
      return urls.map((u) => addTab(w, u));
    },
    closeAll: () => windows.splice(0),
    navigate: (id, url) => Object.assign(tabById(id), { url, title: url }),
    urls: () => windows.flatMap((w) => w.tabs.map((t) => t.url)),
    /** Simulate quitting and reopening: all ids change, session storage is cleared. */
    restart: () => {
      for (const k of Object.keys(session)) delete session[k];
      for (const w of windows) {
        w.id = nextId++;
        for (const t of w.tabs) t.id = nextId++;
      }
    },
  };
}
