// Loads the in-page vmangos wasm module and exposes the synchronous loopback transport used by
// the Rust client: window.votServer.push/pull/pending/tick. The server module is built with
// Emscripten pthreads, so the page must be cross-origin isolated.
//
// Character/login/world SQLite state persists across reloads in IndexedDB. The preloaded
// /votdata seed is used on first run; later runs restore the saved databases over MEMFS before
// server main opens them, and snapshots are written after a WAL checkpoint. The saved snapshot is
// fingerprinted against the bundled seed so a rebuilt bundle never restores stale state.
//
// Because IndexedDB commits started during unload can still be cut off by navigation, pagehide and
// hidden visibilitychange also capture the server's live player row through a synchronous wasm
// export into localStorage (`benilla.position.v1`). The next boot stages it back into MEMFS before
// server main runs; the server validates the record and applies it before character select.
(function () {
  const base = new URL('./vmangos/', location.href).href;
  const DB_NAME = 'vot-server-state';
  const DB_STORE = 'files';
  const META_KEY = '__seed_fingerprint__';
  const DB_NAMES = ['characters.sqlite', 'login.sqlite', 'world.sqlite'];
  const SAVE_INTERVAL_MS = 5000;
  const RETRY_INTERVAL_MS = 2000;
  // Minimum spacing between observe-driven snapshots, so a 1.2 s server position save does not
  // turn into a write every tick while a short pause still snapshots within about a second.
  const SAVE_THROTTLE_MS = 1000;
  const POSITION_HINT_KEY = 'benilla.position.v1';
  const POSITION_HINT_FILE = '/votdata/vot_position.hint';
  const POSITION_HINT_TAG = 'VOTHINT1';

  function localGet(key) {
    try {
      if (window.benillaLocalState && typeof window.benillaLocalState.get === 'function') {
        return window.benillaLocalState.get(key);
      }
      return window.localStorage.getItem(key);
    } catch (e) {
      return null;
    }
  }

  function localSet(key, value) {
    try {
      if (window.benillaLocalState && typeof window.benillaLocalState.set === 'function') {
        return !!window.benillaLocalState.set(key, value);
      }
      window.localStorage.setItem(key, value);
      return true;
    } catch (e) {
      return false;
    }
  }

  function localRemove(key) {
    try {
      if (window.benillaLocalState && typeof window.benillaLocalState.remove === 'function') {
        return !!window.benillaLocalState.remove(key);
      }
      window.localStorage.removeItem(key);
      return true;
    } catch (e) {
      return false;
    }
  }

  // Accept only the compact record the server export writes: tag, three unsigned integers and four
  // finite decimal numbers. Returns the normalized single-space, newline-terminated text or null.
  function normalizeHintText(text) {
    if (typeof text !== 'string') return null;
    const parts = text.trim().split(/\s+/);
    if (parts.length !== 8 || parts[0] !== POSITION_HINT_TAG) return null;
    for (let i = 1; i <= 3; i++) {
      if (!/^\d+$/.test(parts[i])) return null;
    }
    for (let i = 4; i <= 7; i++) {
      if (!/^-?\d+(?:\.\d+)?$/.test(parts[i]) || !Number.isFinite(Number(parts[i]))) return null;
    }
    return `${POSITION_HINT_TAG} ${parts.slice(1).join(' ')}\n`;
  }

  // The stored hint is usable only under the same bundled seed fingerprint it was captured with.
  function loadPositionHint(fingerprint) {
    const raw = localGet(POSITION_HINT_KEY);
    if (raw === null || raw === undefined || raw === '') return null;
    let record = null;
    try {
      record = JSON.parse(raw);
    } catch (e) {
      record = null;
    }
    const hint =
      record && record.v === 1 && record.fingerprint === fingerprint
        ? normalizeHintText(record.hint)
        : null;
    if (!hint) {
      localRemove(POSITION_HINT_KEY);
      return null;
    }
    return hint;
  }

  const warned = new Set();
  function warnOnce(key, message, error) {
    if (warned.has(key)) return;
    warned.add(key);
    if (error !== undefined) console.warn(`[vot-bridge] ${message}`, error);
    else console.warn(`[vot-bridge] ${message}`);
  }

  let dbPromise = null;
  let dbHandle = null;
  function openIdb() {
    if (!('indexedDB' in window)) {
      return Promise.reject(new Error('IndexedDB is unavailable'));
    }
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, 1);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE);
        };
        request.onsuccess = () => {
          const db = request.result;
          db.onversionchange = () => {
            db.close();
            dbPromise = null;
            if (dbHandle === db) dbHandle = null;
          };
          resolve(db);
        };
        request.onerror = () => reject(request.error || new Error('opening IndexedDB failed'));
      });
      dbPromise.catch(() => {
        dbPromise = null;
      });
    }
    return dbPromise;
  }

  function txDone(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    });
  }

  function getAsPromise(store, key) {
    return new Promise((resolve, reject) => {
      const request = store.get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('IndexedDB get failed'));
    });
  }

  async function idbClear() {
    const db = await openIdb();
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).clear();
    await txDone(tx);
  }

  async function idbLoad(fingerprint) {
    const db = await openIdb();
    const keys = [META_KEY];
    for (const name of DB_NAMES) keys.push(name, `${name}-wal`);
    const tx = db.transaction(DB_STORE, 'readonly');
    const store = tx.objectStore(DB_STORE);
    const values = await Promise.all(keys.map((key) => getAsPromise(store, key)));
    const saved = {};
    keys.forEach((key, i) => {
      if (values[i] !== undefined && values[i] !== null) saved[key] = values[i];
    });
    const complete =
      saved[META_KEY] === fingerprint &&
      DB_NAMES.every(
        (name) => saved[name] instanceof Uint8Array && saved[name].byteLength > 0,
      );
    if (!complete) {
      if (Object.keys(saved).length > 0) {
        try {
          await idbClear();
        } catch (e) {
          warnOnce('clear-stale', 'could not clear stale IndexedDB state', e);
        }
      }
      return null;
    }
    return saved;
  }

  // Starts the transaction synchronously on an already open connection, so an unload snapshot is
  // not sitting behind an await before the transaction exists. Throws if the handle is unusable.
  function idbPutSync(db, ops, fingerprint) {
    const tx = db.transaction(DB_STORE, 'readwrite');
    const store = tx.objectStore(DB_STORE);
    for (const op of ops) {
      if (op.del !== undefined) store.delete(op.del);
      else store.put(op.bytes, op.put);
    }
    store.put(fingerprint, META_KEY);
    return txDone(tx);
  }

  function primeDb() {
    openIdb()
      .then((db) => {
        dbHandle = db;
      })
      .catch(() => {});
  }

  async function idbSave(ops, fingerprint) {
    const db = await openIdb();
    return idbPutSync(db, ops, fingerprint);
  }

  async function deleteIdb() {
    if (!('indexedDB' in window)) return;
    dbPromise = null;
    await new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase(DB_NAME);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error || new Error('IndexedDB delete failed'));
      request.onblocked = () =>
        reject(new Error('IndexedDB delete is blocked by another open tab'));
    });
  }

  function fsStat(FS, path) {
    try {
      return FS.stat(path);
    } catch (e) {
      return null;
    }
  }

  function statSig(stat) {
    const m = stat.mtime;
    const mt = m && typeof m.getTime === 'function' ? m.getTime() : Number(m || 0);
    return `${stat.size || 0}:${mt}`;
  }

  function readCopy(FS, path) {
    const data = FS.readFile(path);
    return data instanceof Uint8Array ? data.slice() : new Uint8Array(data).slice();
  }

  // Stable fingerprint over all three bundled seed databases. Any rebuild that changes the
  // world, character seed or login seed changes this string and invalidates old IndexedDB state.
  function fingerprintBytes(bytes) {
    let h1 = 2166136261 >>> 0;
    let h2 = 5381 >>> 0;
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      h1 = Math.imul(h1 ^ b, 16777619) >>> 0;
      h2 = (Math.imul(h2, 33) + b) >>> 0;
    }
    return `${bytes.byteLength}:${h1.toString(16)}:${h2.toString(16)}`;
  }

  function seedFingerprint(FS) {
    return DB_NAMES.map((name) => {
      const path = `/votdata/${name}`;
      if (!fsStat(FS, path)) throw new Error(`missing preloaded ${path}`);
      return `${name}=${fingerprintBytes(readCopy(FS, path))}`;
    }).join('|');
  }

  async function waitForPreload(M) {
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      if (fsStat(M.FS, '/votdata/world.sqlite')) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('timed out waiting for the /votdata preload');
  }

  function restoreSaved(FS, saved, state) {
    state.savedWalKeys.clear();
    for (const name of DB_NAMES) {
      const db = saved[name];
      if (!(db instanceof Uint8Array) || db.byteLength === 0) {
        throw new Error(`saved snapshot is missing ${name}`);
      }
    }
    for (const name of DB_NAMES) {
      const path = `/votdata/${name}`;
      try {
        FS.unlink(`${path}-wal`);
      } catch (e) {}
      // Never restore the WAL index file: SQLite rebuilds it from the database and WAL.
      try {
        FS.unlink(`${path}-shm`);
      } catch (e) {}
    }
    for (const name of DB_NAMES) {
      FS.writeFile(`/votdata/${name}`, new Uint8Array(saved[name]));
    }
    for (const name of DB_NAMES) {
      const wal = saved[`${name}-wal`];
      if (wal && wal.byteLength > 0) {
        FS.writeFile(`/votdata/${name}-wal`, new Uint8Array(wal));
        state.savedWalKeys.add(`${name}-wal`);
      }
    }
    state.restored = true;
  }

  // preRun hook: hold server main until the preloaded seed and the optional IDB restore are in
  // place, then restore saved databases over MEMFS (first run keeps the preloaded seed files).
  function installRestore(M, state) {
    if (!M || typeof M.addRunDependency !== 'function') return;
    M.addRunDependency('vot-idb-restore');
    (async () => {
      try {
        if (
          !M.FS ||
          typeof M.FS.stat !== 'function' ||
          typeof M.FS.writeFile !== 'function' ||
          typeof M.FS.readFile !== 'function'
        ) {
          warnOnce('fs-missing', 'IndexedDB persistence disabled: server module has no FS export');
          return;
        }
        await waitForPreload(M);
        state.fingerprint = seedFingerprint(M.FS);
        if (state.skipRestore) return;
        // Stage the stored unload position hint for the server to validate and apply at startup.
        // The hint file is separate from the three databases, so writing it before the restore
        // below is safe; the server only reads it after server main starts.
        const hint = loadPositionHint(state.fingerprint);
        if (hint) {
          try {
            M.FS.writeFile(POSITION_HINT_FILE, new TextEncoder().encode(hint));
          } catch (e) {
            warnOnce('hint-stage', 'could not stage saved position hint', e);
            localRemove(POSITION_HINT_KEY);
          }
        }
        const saved = await idbLoad(state.fingerprint).catch((e) => {
          warnOnce('idb-load', 'could not read saved server state', e);
          return null;
        });
        if (!saved) return;
        const seeds = {};
        for (const name of DB_NAMES) seeds[name] = readCopy(M.FS, `/votdata/${name}`);
        try {
          restoreSaved(M.FS, saved, state);
        } catch (e) {
          // All-or-nothing: put every seed database back if any write failed partway.
          for (const name of DB_NAMES) {
            const path = `/votdata/${name}`;
            try {
              M.FS.writeFile(path, seeds[name]);
            } catch (_) {}
            try {
              M.FS.unlink(`${path}-wal`);
            } catch (_) {}
            try {
              M.FS.unlink(`${path}-shm`);
            } catch (_) {}
          }
          state.restored = false;
          state.savedWalKeys.clear();
          warnOnce('restore-failed', 'server state restore failed; using the preloaded seed', e);
        }
      } catch (e) {
        warnOnce('restore-failed', 'server state restore failed; using the preloaded seed', e);
      } finally {
        try {
          M.removeRunDependency('vot-idb-restore');
        } catch (e) {}
      }
    })();
  }

  const api = {
    ready: null,
    _mod: null,
    _observe: null,
    push(bytes) {
      const mod = api._mod;
      if (!mod || !bytes || !bytes.length) return;
      const ptr = mod._malloc(bytes.length);
      mod.HEAPU8.set(bytes, ptr);
      mod._vot_server_push(ptr, bytes.length);
      mod._free(ptr);
    },
    pull(max) {
      const mod = api._mod;
      if (!mod) return new Uint8Array(0);
      const pending = mod._vot_server_pending();
      if (!pending) return new Uint8Array(0);
      const cap = Math.min(pending, Math.max(1, max | 0));
      const ptr = mod._malloc(cap);
      const got = mod._vot_server_pull(ptr, cap);
      const out = mod.HEAPU8.slice(ptr, ptr + got);
      mod._free(ptr);
      return out;
    },
    pending() {
      return api._mod ? api._mod._vot_server_pending() : 0;
    },
    tick(ms) {
      if (!api._mod) return;
      api._mod._vot_server_tick(ms | 0);
      if (api._observe) {
        try {
          api._observe();
        } catch (e) {
          warnOnce('observe', 'could not observe server database changes', e);
        }
      }
    },
  };
  let saveNowImpl = () => Promise.resolve(false);
  api.saveNow = function () {
    return Promise.resolve(api.ready).then(
      () => saveNowImpl(),
      () => false,
    );
  };
  api.flush = api.saveNow;
  window.votServer = api;
  if (typeof window.createVmangosModule !== 'function') {
    api.ready = Promise.reject(new Error('vmangos module failed to load'));
    return;
  }

  function attachPersistence(mod, state) {
    if (
      !mod ||
      !mod.FS ||
      typeof mod.FS.readFile !== 'function' ||
      typeof mod.FS.stat !== 'function'
    ) {
      warnOnce('fs-missing-save', 'IndexedDB persistence disabled: server module has no FS export');
      return;
    }
    const FS = mod.FS;
    let fingerprint = state.fingerprint;
    if (!fingerprint) {
      try {
        fingerprint = seedFingerprint(FS);
      } catch (e) {
        warnOnce('fingerprint', 'could not fingerprint server seed databases', e);
        return;
      }
    }
    let lastDbSigs = new Map();
    let lastWalSigs = new Map();
    let savedWalKeys = state.savedWalKeys;
    let lastObserved = new Map();
    let pendingSave = null;
    let saveRequested = false;
    let forceRequested = false;
    let retryTimer = null;
    let throttleTimer = null;
    let snapshotSeq = 0;
    let appliedSeq = 0;
    let lastSaveStarted = 0;
    let warnedFlush = false;
    let hintSeq = 0;

    // The localStorage hint is cleared only after an IndexedDB snapshot covering it succeeds, so a
    // failed or raced commit cannot lose the unload position. A snapshot taken before a newer
    // unload hint must not clear that newer hint.
    function clearHintIfCovered(seqHint) {
      if (seqHint !== hintSeq) return;
      const raw = localGet(POSITION_HINT_KEY);
      if (raw === null || raw === undefined || raw === '') return;
      localRemove(POSITION_HINT_KEY);
    }

    // pagehide / hidden visibilitychange: ask the server for the live player row, read it
    // synchronously from MEMFS and store it in localStorage before any IndexedDB work starts.
    function capturePositionHint() {
      const mod = api._mod;
      if (!mod || !mod.FS || typeof mod._vot_server_export_position_hint !== 'function') return;
      let text = null;
      try {
        if (mod._vot_server_export_position_hint()) {
          text = normalizeHintText(new TextDecoder().decode(mod.FS.readFile(POSITION_HINT_FILE)));
        }
      } catch (e) {
        warnOnce('hint-capture', 'could not capture player position hint', e);
      } finally {
        try {
          mod.FS.unlink(POSITION_HINT_FILE);
        } catch (e) {}
      }
      if (!text) return;
      const stored = localSet(
        POSITION_HINT_KEY,
        JSON.stringify({ v: 1, fingerprint, hint: text }),
      );
      if (!stored) {
        warnOnce('hint-store', 'could not store player position hint in localStorage');
        return;
      }
      hintSeq += 1;
    }

    function pathSig(path) {
      const stat = fsStat(FS, path);
      if (!stat) return 'missing';
      if (path.endsWith('-wal') && (stat.size || 0) === 0) return 'empty';
      return statSig(stat);
    }

    function observe() {
      let changed = false;
      for (const name of DB_NAMES) {
        for (const suffix of ['', '-wal']) {
          const path = `/votdata/${name}${suffix}`;
          const sig = pathSig(path);
          if (lastObserved.has(path)) {
            if (lastObserved.get(path) !== sig) changed = true;
          }
          lastObserved.set(path, sig);
        }
      }
      if (changed) scheduleSave(false);
    }

    function checkpoint() {
      if (typeof mod._vot_server_checkpoint === 'function') {
        try {
          const ok = !!mod._vot_server_checkpoint();
          if (!ok) {
            warnOnce(
              'checkpoint-busy',
              'server WAL checkpoint reported busy or failed; snapshotting WAL fallback',
            );
          }
          return ok;
        } catch (e) {
          warnOnce('checkpoint', 'server WAL checkpoint failed', e);
          return false;
        }
      }
      if (!warnedCheckpoint) {
        warnedCheckpoint = true;
        warnOnce(
          'no-checkpoint',
          'server module has no _vot_server_checkpoint; snapshotting databases with WAL files',
        );
      }
      return false;
    }

    let warnedCheckpoint = false;

    // Synchronously save in-memory player state and checkpoint the databases. Falls back to the
    // plain checkpoint export when the server module predates vot_server_flush_state.
    function flushServer() {
      if (typeof mod._vot_server_flush_state === 'function') {
        try {
          const ok = !!mod._vot_server_flush_state();
          if (!ok) {
            warnOnce(
              'flush-busy',
              'server state flush/checkpoint reported busy or failed; snapshotting paired databases and WAL',
            );
          }
          return ok;
        } catch (e) {
          warnOnce('flush', 'server state flush failed', e);
          return false;
        }
      }
      if (!warnedFlush) {
        warnedFlush = true;
        warnOnce(
          'no-flush',
          'server module has no _vot_server_flush_state; falling back to _vot_server_checkpoint',
        );
      }
      return checkpoint();
    }

    // Flush, then read every changed database and WAL synchronously in one turn. Returns the ops
    // plus the signatures to record once the transaction commits.
    function takeSnapshot() {
      flushServer();
      const ops = [];
      const nextDb = new Map(lastDbSigs);
      const nextWal = new Map(lastWalSigs);
      const nextWalKeys = new Set(savedWalKeys);
      const nextObserved = new Map();
      for (const name of DB_NAMES) {
        const path = `/votdata/${name}`;
        const stat = fsStat(FS, path);
        const dbSig = stat ? statSig(stat) : 'missing';
        nextObserved.set(path, pathSig(path));
        if (lastDbSigs.get(name) !== dbSig) {
          if (!stat) throw new Error(`server database ${name} is missing`);
          ops.push({ put: name, bytes: readCopy(FS, path) });
          nextDb.set(name, dbSig);
        }
        const walPath = `${path}-wal`;
        const walStat = fsStat(FS, walPath);
        const walSig = walStat && (walStat.size || 0) > 0 ? statSig(walStat) : null;
        nextObserved.set(walPath, pathSig(walPath));
        if (lastWalSigs.get(name) !== walSig) {
          if (walSig) {
            ops.push({ put: `${name}-wal`, bytes: readCopy(FS, walPath) });
            nextWalKeys.add(`${name}-wal`);
          } else if (savedWalKeys.has(`${name}-wal`)) {
            ops.push({ del: `${name}-wal` });
            nextWalKeys.delete(`${name}-wal`);
          }
          nextWal.set(name, walSig);
        }
      }
      return {
        ops,
        next: { db: nextDb, wal: nextWal, walKeys: nextWalKeys, observed: nextObserved },
        hintSeq,
      };
    }

    function applySigs(seq, next) {
      if (seq < appliedSeq) return;
      appliedSeq = seq;
      lastDbSigs = next.db;
      lastWalSigs = next.wal;
      savedWalKeys = next.walKeys;
      lastObserved = next.observed;
    }

    function resetSigs(seq) {
      if (seq < appliedSeq) return;
      lastDbSigs = new Map();
      lastWalSigs = new Map();
      lastObserved = new Map();
    }

    function scheduleRetry() {
      if (retryTimer) return;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        scheduleSave(true);
      }, RETRY_INTERVAL_MS);
    }

    function onSaveFailure(seq, e) {
      warnOnce('idb-save', 'could not save server state to IndexedDB; will retry', e);
      if (e && e.name === 'InvalidStateError') dbHandle = null;
      resetSigs(seq);
      scheduleRetry();
    }

    function commitSnapshot(seq, snap) {
      const { ops, next } = snap;
      if (ops.length === 0) {
        applySigs(seq, next);
        clearHintIfCovered(snap.hintSeq);
        return Promise.resolve(true);
      }
      let batch;
      if (dbHandle) {
        try {
          batch = idbPutSync(dbHandle, ops, fingerprint);
        } catch (e) {
          batch = Promise.reject(e);
        }
      } else {
        batch = idbSave(ops, fingerprint);
      }
      return batch.then(
        () => {
          applySigs(seq, next);
          clearHintIfCovered(snap.hintSeq);
          return true;
        },
        (e) => {
          onSaveFailure(seq, e);
          return false;
        },
      );
    }

    async function saveOnce() {
      if (!api._mod) return false;
      lastSaveStarted = Date.now();
      const seq = ++snapshotSeq;
      let snap;
      try {
        snap = takeSnapshot();
      } catch (e) {
        onSaveFailure(seq, e);
        return false;
      }
      return commitSnapshot(seq, snap);
    }

    // Unload path: flush and start the IndexedDB transaction with no await before it when the
    // connection is already open. Best effort, as any IndexedDB commit during unload is.
    function flushSnapshotNow() {
      if (!api._mod) return;
      lastSaveStarted = Date.now();
      const seq = ++snapshotSeq;
      let snap;
      try {
        snap = takeSnapshot();
      } catch (e) {
        onSaveFailure(seq, e);
        return;
      }
      commitSnapshot(seq, snap).then(
        () => {},
        () => {},
      );
    }

    async function runSaves() {
      let ok = true;
      while (saveRequested) {
        const force = forceRequested;
        if (!force) {
          const wait = SAVE_THROTTLE_MS - (Date.now() - lastSaveStarted);
          if (wait > 0) {
            await new Promise((resolve) => setTimeout(resolve, wait));
            if (!saveRequested) break;
          }
        }
        saveRequested = false;
        forceRequested = false;
        try {
          const saved = await saveOnce();
          if (!saved) ok = false;
        } catch (e) {
          ok = false;
          onSaveFailure(++snapshotSeq, e);
          break;
        }
      }
      return ok;
    }

    function scheduleSave(force) {
      if (force === true) {
        forceRequested = true;
        if (throttleTimer) {
          clearTimeout(throttleTimer);
          throttleTimer = null;
        }
      }
      saveRequested = true;
      if (!pendingSave) {
        if (!forceRequested) {
          const wait = SAVE_THROTTLE_MS - (Date.now() - lastSaveStarted);
          if (wait > 0) {
            if (!throttleTimer) {
              throttleTimer = setTimeout(() => {
                throttleTimer = null;
                scheduleSave(false);
              }, wait);
            }
            return Promise.resolve(false);
          }
        }
        pendingSave = runSaves()
          .catch(() => {
            return false;
          })
          .finally(() => {
            pendingSave = null;
            if (saveRequested) scheduleSave(false);
          });
      }
      return pendingSave;
    }

    saveNowImpl = () => scheduleSave(true);
    api._observe = observe;

    try {
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    } catch (e) {}
    primeDb();
    // Commit the restored (and any hint-applied) database state once at boot, so IndexedDB holds
    // the applied state before character select and the stored localStorage hint can be cleared
    // only after that snapshot succeeds.
    scheduleSave(true);
    setInterval(() => scheduleSave(true), SAVE_INTERVAL_MS);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        capturePositionHint();
        flushSnapshotNow();
      }
    });
    window.addEventListener('pagehide', () => {
      capturePositionHint();
      flushSnapshotNow();
    });
  }

  const resetDb = new URLSearchParams(location.search).get('resetDb') === '1';
  api.ready = (async () => {
    if (resetDb) {
      localRemove(POSITION_HINT_KEY);
      try {
        await deleteIdb();
      } catch (e) {
        warnOnce('idb-reset', 'could not reset IndexedDB state', e);
      }
    }
    const state = {
      restored: false,
      skipRestore: resetDb,
      fingerprint: null,
      savedWalKeys: new Set(),
    };
    const mod = await window.createVmangosModule({
      locateFile: (name) => {
        const path = String(name);
        if (path.includes('?')) return base + path;
        const versions = window.__benillaVersions;
        const token = versions && versions[`/vmangos/${path}`];
        return base + path + (token ? `?v=${encodeURIComponent(token)}` : '');
      },
      preRun: [
        function (M) {
          installRestore(M, state);
        },
      ],
    });
    api._mod = mod;
    attachPersistence(mod, state);
    return mod;
  })();
})();
