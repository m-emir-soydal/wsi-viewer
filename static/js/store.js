// Browser-side persistence. Nothing here is sent to the server.
//  - Annotations (can be large): IndexedDB, one record per slide key.
//  - Preferences and annotation classes (small): localStorage.

const DB_NAME = 'wsi-viewer';
const STORE = 'slides';
let dbPromise = null;

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((ok, fail) => {
      if (!('indexedDB' in window)) return fail(new Error('IndexedDB unavailable'));
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => ok(req.result);
      req.onerror = () => fail(req.error);
    });
  }
  return dbPromise;
}

async function idb(mode, fn) {
  const db = await openDb();
  return new Promise((ok, fail) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => ok(req && req.result);
    tx.onerror = () => fail(tx.error);
    tx.onabort = () => fail(tx.error);
  });
}

/** Saved state for one slide: {anns: [...], rulers: [...]} or null. */
export async function loadSlideData(key) {
  try {
    return (await idb('readonly', s => s.get(key))) ?? null;
  } catch {
    try { return JSON.parse(localStorage.getItem(`wsi.slide.${key}`)) ?? null; } catch { return null; }
  }
}

export async function saveSlideData(key, data) {
  const record = { ...data, updated: new Date().toISOString() };
  try {
    await idb('readwrite', s => s.put(record, key));
  } catch {
    // Private browsing in some browsers blocks IndexedDB: fall back to localStorage (about 5 MB).
    localStorage.setItem(`wsi.slide.${key}`, JSON.stringify(record));
  }
}

export function loadPref(name, fallback) {
  try {
    const v = localStorage.getItem(`wsi.${name}`);
    return v === null ? fallback : JSON.parse(v);
  } catch { return fallback; }
}

export function savePref(name, value) {
  try { localStorage.setItem(`wsi.${name}`, JSON.stringify(value)); } catch { /* storage full or blocked */ }
}
