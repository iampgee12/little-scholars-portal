// Watchdog for the online portal (not the offline exam computer).
//
// The server does its work on one thread. If one request gets stuck on a job
// (a loop that never ends, a very long task), every other visitor waits and
// the portal looks frozen while the machine still counts as "running", so Fly
// never restarts it. This file adds two things:
//
// 1. A slow-page note: any request taking longer than SLOW_MS is written to the
//    log as "[slow] 4.2s GET /api/..." (the path only, never the query string,
//    so no names or other details reach the log).
// 2. A watchdog on its own thread. The main thread ticks a shared clock once a
//    second. If the clock stops for WARN_MS the watchdog logs which requests
//    were running; if it stays stopped for STALL_MS it ends the server, and Fly
//    starts it again (restart policy in fly.toml). Saved data is untouched:
//    everything lives in the database on the data disk.
//
// The watchdog writes straight to the log with fs.writeSync, because a stuck
// main thread can't pass on its messages.
const { Worker, isMainThread } = require('node:worker_threads');

const SLOW_MS = 3000;
const WARN_MS = 15000;
const STALL_MS = 60000;
const INFLIGHT_BYTES = 8192;

function startWatchdog() {
  if (!isMainThread) return { track() {} };
  // [0] last tick (ms since start), [1] length of the in-flight list text
  const clock = new SharedArrayBuffer(16);
  const beat = new Float64Array(clock);
  const inflightBuf = new SharedArrayBuffer(INFLIGHT_BYTES);
  const inflightBytes = new Uint8Array(inflightBuf);
  const started = Date.now();
  const tick = () => { beat[0] = Date.now() - started; };
  tick();
  setInterval(tick, 1000).unref();

  // requests being handled now, so a stuck one can be named
  const inflight = new Map();
  let nextId = 1;
  const publish = () => {
    const text = [...inflight.values()]
      .map(r => `${r.method} ${r.path}`)
      .join('; ')
      .slice(0, INFLIGHT_BYTES - 1);
    const bytes = Buffer.from(text, 'utf8').subarray(0, INFLIGHT_BYTES);
    inflightBytes.fill(0);
    inflightBytes.set(bytes);
    beat[1] = bytes.length;
  };

  const worker = new Worker(`
    const { workerData } = require('node:worker_threads');
    const fs = require('node:fs');
    const beat = new Float64Array(workerData.clock);
    const bytes = new Uint8Array(workerData.inflight);
    const started = workerData.started;
    let warned = false;
    const say = msg => { try { fs.writeSync(2, '[watchdog] ' + msg + '\\n'); } catch {} };
    const running = () => Buffer.from(bytes.slice(0, beat[1])).toString('utf8') || 'none recorded';
    setInterval(() => {
      const stuck = Date.now() - started - beat[0];
      if (stuck < workerData.warnMs) { warned = false; return; }
      if (!warned) { warned = true; say('server stuck for ' + Math.round(stuck / 1000) + 's. Running: ' + running()); }
      if (stuck >= workerData.stallMs) {
        say('still stuck after ' + Math.round(stuck / 1000) + 's, restarting. Running: ' + running());
        process.kill(process.pid, 'SIGKILL');
      }
    }, 5000);
  `, { eval: true, workerData: { clock, inflight: inflightBuf, started, warnMs: WARN_MS, stallMs: STALL_MS } });
  worker.unref();
  worker.on('error', err => console.error('[watchdog] stopped:', err.message));

  return {
    // call at the start of each request
    track(req, res, url) {
      const id = nextId++;
      const at = Date.now();
      inflight.set(id, { method: req.method, path: url.pathname, at });
      publish();
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        inflight.delete(id);
        publish();
        const ms = Date.now() - at;
        if (ms >= SLOW_MS) console.log(`[slow] ${(ms / 1000).toFixed(1)}s ${req.method} ${url.pathname} (${res.statusCode})`);
      };
      res.on('finish', finish);
      res.on('close', finish);
    },
  };
}

module.exports = { startWatchdog };
