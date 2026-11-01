// Regression: background panel traffic got the home IP banned by the
// reseller's CDN proxy ("CDN PROXY SERVICE / tengine" behind Cloudflare
// — 403 for every request from the IP, any UA, any device). After each
// movie index build, prewarmQualityCache (3-wide) and
// prewarmAudioInfoCache (2-wide, up to 1500 titles) fired get_vod_info
// back-to-back with no delay, zero-dimension titles were never cached so
// they were re-fetched every run, and nothing noticed the 403 — the loops
// kept hammering a panel that had already banned us.
//
// Two layers, mirroring transcode-fallback.test.js:
//   1. Unit tests on lib/panel-guard.js (breaker + pacer).
//   2. A static scan of server.js proving it's wired in.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { createPanelGuard, createPacer } = require("../lib/panel-guard");

const quiet = { warn() {}, log() {} };
const COOLDOWN = 60 * 60 * 1000;

function guardAt(clock) {
  return createPanelGuard({ cooldownMs: COOLDOWN, now: () => clock.t, log: quiet });
}

test("a 403 pauses the host for the cooldown, then it lapses", () => {
  const clock = { t: 1_000_000 };
  const g = guardAt(clock);
  assert.equal(g.isPaused("http://a"), false);
  g.note("http://a", 403);
  assert.equal(g.isPaused("http://a"), true);
  assert.deepEqual(g.status(), { paused: true, until: 1_000_000 + COOLDOWN });
  clock.t += COOLDOWN - 1;
  assert.equal(g.isPaused("http://a"), true);
  clock.t += 1;
  assert.equal(g.isPaused("http://a"), false);
  assert.equal(g.status().paused, false);
});

test("a 2xx clears the pause early; other errors leave it alone", () => {
  const clock = { t: 0 };
  const g = guardAt(clock);
  g.note("http://a", 403);
  g.note("http://a", 500);
  g.note("http://a", 404);
  assert.equal(g.isPaused("http://a"), true);
  g.note("http://a", 200);
  assert.equal(g.isPaused("http://a"), false);
});

test("a repeat 403 extends the window", () => {
  const clock = { t: 0 };
  const g = guardAt(clock);
  g.note("http://a", 403);
  clock.t += COOLDOWN / 2;
  g.note("http://a", 403);
  clock.t += COOLDOWN * 0.75;
  assert.equal(g.isPaused("http://a"), true);
});

test("hosts are isolated (a member's reseller isn't paused by ours)", () => {
  const g = guardAt({ t: 0 });
  g.note("http://a", 403);
  assert.equal(g.isPaused("http://b"), false);
});

test("logs once per trip and once on recovery", () => {
  const lines = [];
  const g = createPanelGuard({ now: () => 0, log: { warn: (m) => lines.push(m), log: (m) => lines.push(m) } });
  g.note("http://a", 403);
  g.note("http://a", 403);
  g.note("http://a", 200);
  g.note("http://a", 200);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /pausing background panel calls/);
  assert.match(lines[1], /resumed/);
});

test("pacer serializes callers at least gapMs apart, in call order", async () => {
  const clock = { t: 0 };
  const sleep = async (ms) => { clock.t += ms; };
  const p = createPacer(1000, { now: () => clock.t, sleep });
  const times = [];
  await Promise.all([1, 2, 3].map((n) => p.wait().then(() => times.push([n, clock.t]))));
  assert.deepEqual(times, [[1, 0], [2, 1000], [3, 2000]]);
  clock.t += 5000; // idle longer than the gap → no wait
  await p.wait();
  assert.equal(clock.t, 7000);
});

const SERVER = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
const bodyOf = (start, end) => SERVER.slice(SERVER.indexOf(start), SERVER.indexOf(end, SERVER.indexOf(start)));

test("xtream() and probePanel() report status to the guard; background calls fail fast", () => {
  const x = bodyOf("async function xtream(", "\n}\n");
  assert.match(x, /panelGuard\.note\(actx\.host, res\.status\)/);
  assert.match(x, /background && panelGuard\.isPaused\(actx\.host\)/);
  assert.ok(x.indexOf("panelGuard.isPaused") < x.indexOf("await fetch("), "pause check precedes the fetch");
  assert.match(bodyOf("async function probePanel(", "\n}\n"), /panelGuard\.note\(host, res\.status\)/);
});

test("prewarms are serial, paced, background, and stop when paused", () => {
  assert.match(SERVER, /const AUDIO_PREWARM_CONCURRENCY = 1;/);
  assert.match(SERVER, /const QUALITY_PREWARM_CONCURRENCY = 1;/);
  for (const fn of ["async function prewarmAudioInfoCache(", "async function prewarmQualityCache("]) {
    const b = bodyOf(fn, "\n}\n");
    assert.match(b, /panelPacer\.wait\(\)/, `${fn} paced`);
    assert.match(b, /verifyQuality4k\(s\.id, actx, \{ background: true \}\)/, `${fn} background`);
    assert.match(b, /panelGuard\.isPaused\(actx\.host\)\) \{ paused = true; break; \}/, `${fn} stops when paused`);
  }
});

test("zero-dimension titles are cached (no_dims) instead of re-fetched every run", () => {
  const b = bodyOf("async function verifyQuality4k(", "\n}\n");
  assert.match(b, /no_dims: true/);
  assert.match(b, /is4k: null/); // never demotes an unknown title
  assert.doesNotMatch(b, /if \(!w && !h\) return null;/);
});

test("index builds are paced, background, and don't save a paused build", () => {
  const b = bodyOf("async function buildIndex(", "\n}\n");
  assert.match(b, /indexPacer\.wait\(\)/);
  assert.match(b, /xtream\(m\.list, \{ category_id: c\.category_id \}, \{[^}]*background: true/);
  const pausedAt = b.indexOf("panel paused (403) during build");
  assert.ok(pausedAt > 0 && pausedAt < b.indexOf("saveIndexToDisk("), "paused check precedes the save");
  assert.match(bodyOf("async function fetchCategoriesResilient(", "\n}\n"), /background: true/);
});

// Every open tab used to POST /api/refresh hourly — a full panel rebuild
// plus cache.clear() per tab per hour.
const APP = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");

test("the hourly client timer reloads from our server, never forces a panel refresh", () => {
  const timers = APP.match(/setInterval\([^\n]*60 \* 60 \* 1000\)/g) || [];
  assert.ok(timers.length >= 1, "hourly timer exists");
  for (const t of timers) {
    assert.doesNotMatch(t, /refresh\.click|api\/refresh/, t);
  }
  assert.match(APP, /setInterval\(\(\) => \{ reloadLibrary\(\)/);
  const reload = bodyOfIn(APP, "async function reloadLibrary(", "\n}\n");
  assert.doesNotMatch(reload, /api\/refresh/);
});

test("/api/refresh has a cooldown that short-circuits before the probe and cache wipe", () => {
  assert.match(SERVER, /const REFRESH_COOLDOWN_MS = 10 \* 60 \* 1000;/);
  const b = bodyOf('app.post("/api/refresh"', "\n});\n");
  const throttle = b.indexOf("throttled: true");
  assert.ok(throttle > 0, "returns throttled");
  assert.ok(throttle < b.indexOf("pickPanel("), "before the probe");
  assert.ok(throttle < b.indexOf("cache.clear()"), "before the cache wipe");
});

function bodyOfIn(src, start, end) {
  const i = src.indexOf(start);
  return src.slice(i, src.indexOf(end, i));
}
