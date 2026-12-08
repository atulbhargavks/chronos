export const STORES = { events: "seq", snapshots: "seq", meta: "id", workspaces: "id", checkpoints: "id", branches: "id" };
export const DB_VERSION = 1;

/** In-memory store with the same behaviour as the IndexedDB one. Used by tests. */
export function memoryDb({ limit = Infinity } = {}) {
  const data = Object.fromEntries(Object.keys(STORES).map((s) => [s, new Map()]));
  return {
    data,
    get: async (store, key) => structuredClone(data[store].get(key)),
    getAll: async (store) => structuredClone([...data[store].values()]),
    range: async (store, from, to = Infinity) =>
      structuredClone([...data[store].keys()].filter((k) => k >= from && k <= to).sort((a, b) => a - b).map((k) => data[store].get(k))),
    async commit(ops) {
      const adds = ops.filter((o) => o.store === "events" && o.put).length;
      if (adds && data.events.size + adds > limit) {
        throw Object.assign(new Error("Storage quota exceeded"), { name: "QuotaExceededError" });
      }
      for (const o of ops.map((o) => (o.put ? { ...o, put: structuredClone(o.put) } : o))) {
        if (o.put) data[o.store].set(o.put[STORES[o.store]], o.put);
        else if (o.del !== undefined) data[o.store].delete(o.del);
        else for (const k of [...data[o.store].keys()]) if (k >= o.delRange[0] && k <= o.delRange[1]) data[o.store].delete(k);
      }
    },
  };
}

const done = (req) =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

export function idbDb(name = "chronos") {
  let opening;
  const open = () =>
    (opening ??= new Promise((resolve, reject) => {
      const req = indexedDB.open(name, DB_VERSION);
      req.onupgradeneeded = () => {
        for (const [store, keyPath] of Object.entries(STORES)) {
          if (!req.result.objectStoreNames.contains(store)) req.result.createObjectStore(store, { keyPath });
        }
      };
      req.onsuccess = () => resolve(req.result);
      // A newer version's data is left untouched.
      req.onerror = () =>
        reject(req.error?.name === "VersionError" ? new Error("Data was written by a newer version of CHRONOS.") : req.error);
    }));
  const read = async (store) => (await open()).transaction(store).objectStore(store);
  return {
    get: async (store, key) => done((await read(store)).get(key)),
    getAll: async (store) => done((await read(store)).getAll()),
    range: async (store, from, to = Number.MAX_SAFE_INTEGER) =>
      from > to ? [] : done((await read(store)).getAll(IDBKeyRange.bound(from, to))),
    /** All operations succeed together or not at all. */
    async commit(ops) {
      if (!ops.length) return;
      const db = await open();
      await new Promise((resolve, reject) => {
        const tx = db.transaction([...new Set(ops.map((o) => o.store))], "readwrite");
        tx.oncomplete = resolve;
        tx.onabort = tx.onerror = () => reject(tx.error ?? new Error("Write failed"));
        for (const o of ops) {
          const s = tx.objectStore(o.store);
          if (o.put) s.put(o.put);
          else if (o.del !== undefined) s.delete(o.del);
          else s.delete(IDBKeyRange.bound(...o.delRange));
        }
      });
    },
  };
}
