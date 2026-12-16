'use strict';
/**
 * offscreen.js — hosts the SQLite worker (db-worker.js) and relays requests from the
 * extension's service worker. The service worker can't spawn Workers, so this hidden
 * document does it. It is the ONLY context that touches the database (the OPFS pool is
 * exclusive), so there are never conflicting writers.
 *
 * Request  (from background.js):  {target:'eh-sql', op, args}
 * Response (sendResponse):        {ok:true, result} | {ok:false, error}
 */
let worker = null, seq = 0;
const pending = new Map();
let restarts = 0;

// Idle shutdown: the SQLite worker holds a WebAssembly heap (page cache, statement caches, FTS buffers) that
// never shrinks while it lives — ~100-200 MB for a big history, even when nobody is using the extension.
// After IDLE_MS without any request the worker is asked whether it is safe to stop (no import / repair / index
// build running); if so it flushes to disk and is terminated. The next request simply starts a fresh one.
const IDLE_MS = 30000;
let idleTimer = null;
// Optional (Settings → Performance → "Free memory when idle"). The background passes it as ?idle=1 in this page's URL, and
// changes it later with the 'setIdle' message. Off by default: the worker then stays loaded and the UI opens instantly.
let idleEnabled = false;
try { idleEnabled = new URLSearchParams(location.search).get('idle') === '1'; } catch (_) {}
function setIdleEnabled(on) { idleEnabled = !!on; scheduleIdle(); }     // off → cancels a running countdown; on → starts one if nothing is happening
function scheduleIdle() {
  clearTimeout(idleTimer);
  idleTimer = null;
  if (idleEnabled && worker && pending.size === 0) idleTimer = setTimeout(idleRecycle, IDLE_MS);
}
async function idleRecycle() {
  idleTimer = null;
  if (!worker || pending.size) return;
  const r = await call('idleCheck');               // answers immediately, even while the database is busy
  // We are in the microtask right after the reply, so no other request can have been added since.
  if (r.ok && r.result === true && worker && pending.size === 0) {
    resetWorker();
    restarts = 1;                                   // the next start waits ~400 ms so the old worker's file handles are released
  }
  // otherwise (busy, or something arrived): the completion of the last request re-arms the timer
}

function startWorker() {
  worker = new Worker('../js/database/db-worker.js?sqlite3.dir=sqlite&opfs-disable');
  worker.onmessage = (ev) => {
    const m = ev.data;
    if (m && m.recycle) { setTimeout(() => { if (pending.size === 0) resetWorker(); }, 1500); return; }
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.fatal) { resetWorker(); }              // init failed (e.g. storage still locked by a previous instance) — next call starts a fresh worker
    p.resolve(m.ok ? { ok: true, result: m.result } : { ok: false, error: m.error, fatal: !!m.fatal });
    scheduleIdle();                                // (re)start the idle countdown once nothing is pending
  };
  worker.onerror = (e) => {
    const err = 'database worker error: ' + (e.message || e);
    for (const [, p] of pending) p.resolve({ ok: false, error: err });
    pending.clear();
    resetWorker();
  };
}
function resetWorker() { clearTimeout(idleTimer); idleTimer = null; try { if (worker) worker.terminate(); } catch (_) {} worker = null; }

// ONE start at a time: concurrent callers share the same promise. (Starting is async because of the pause below —
// without this, every request arriving during the pause would spawn its own worker and all but the last would be orphaned.)
let starting = null;
function ensureWorker() {
  if (worker) return Promise.resolve();
  if (!starting) {
    starting = (async () => {
      // a previous instance (before an extension reload, or the one just shut down for idling) may still be releasing its OPFS handles
      if (restarts > 0) await new Promise(r => setTimeout(r, Math.min(3000, 400 * restarts)));
      restarts++;
      startWorker();
    })().finally(() => { starting = null; });
  }
  return starting;
    }

function callOnce(op, args) {
  return new Promise(async (resolve) => {
    while (!worker) await ensureWorker();            // loop: the worker may have been reset again while we waited
    const id = ++seq;
    clearTimeout(idleTimer); idleTimer = null;       // busy again — cancel the idle countdown
    pending.set(id, { resolve });
    worker.postMessage({ id, op, args });
  });
}

// If the new worker cannot open the database yet (files still locked by the one that was just closed) the init is
// reported as fatal; wait a little and try again with a fresh worker instead of surfacing "Starting the database" forever.
async function call(op, args) {
  let r;
  for (let attempt = 0; attempt < 4; attempt++) {
    r = await callOnce(op, args);
    if (!r.fatal) return r;
    restarts = Math.max(restarts, attempt + 2);      // longer pause before each retry
  }
  return r;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== 'eh-sql') return;     // not for us — leave it to other listeners
  if (msg.op === 'setIdle') { setIdleEnabled(!!(msg.args && msg.args.enabled)); sendResponse({ ok: true, result: true }); return; }
  if (msg.op === 'shutdownIfIdle') {               // the service worker wants to close this whole page (frees the renderer process too)
    (async () => {
      if (pending.size || starting) return false;
      if (worker) {
        const r = await call('idleCheck');         // false while an import / repair / index build is running
        if (!(r.ok && r.result === true) || pending.size) return false;
        resetWorker();                             // flushed by idleCheck; the page is closed right after this reply
      }
      return true;
    })().then(ok => sendResponse({ ok: true, result: ok }), () => sendResponse({ ok: true, result: false }));
    return true;
  }
  if (msg.op === 'recycle') {                      // WebAssembly memory never shrinks: after a heavy job a fresh worker gives it back
    if (pending.size === 0) { resetWorker(); restarts = 1; }
    sendResponse({ ok: true, result: true }); return;
  }
  call(msg.op, msg.args).then(r => { if (r.ok) restarts = 0; sendResponse(r); });
  return true;                                      // async response
});