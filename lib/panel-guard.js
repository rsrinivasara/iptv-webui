"use strict";

// Background-traffic guard for the Xtream panel's player_api.php.
//
// The reseller's CDN proxy ("CDN PROXY SERVICE / tengine" behind
// Cloudflare) IP-bans clients that look like a flood: every request from
// the banned IP — any UA, any device, even without credentials — gets a
// 403 until the ban lapses. Our background passes (4K verification,
// audio-badge prewarm, category index builds) are exactly that shape:
// thousands of get_vod_info / get_*_streams calls back-to-back. And once
// banned, the loops kept hammering, which can extend the ban.
//
// Two pieces:
//   - createPanelGuard: a per-host breaker. A 403 from player_api pauses
//     BACKGROUND calls to that host for `cooldownMs`; any 2xx clears it.
//     Foreground (user-driven) calls are never blocked, so the first one
//     after the ban lifts is what detects recovery.
//   - createPacer: serializes background callers with a minimum gap
//     between calls, so a prewarm runs at a steady trickle instead of a
//     burst.
//
// Keyed by host so a member on a different reseller isn't paused by the
// owner's ban (or vice versa).
function createPanelGuard({ cooldownMs = 60 * 60 * 1000, now = Date.now, log = console } = {}) {
  const pausedUntil = new Map(); // host -> epoch ms

  function note(host, status) {
    if (!host) return;
    if (status === 403) {
      const wasPaused = isPaused(host);
      pausedUntil.set(host, now() + cooldownMs);
      if (!wasPaused) {
        log.warn(`[panel-guard] ${host} returned 403 — pausing background panel calls for ${Math.round(cooldownMs / 60000)} min`);
      }
    } else if (status >= 200 && status < 300 && pausedUntil.has(host)) {
      pausedUntil.delete(host);
      log.log(`[panel-guard] ${host} answering again — background panel calls resumed`);
    }
  }

  function isPaused(host) {
    const until = pausedUntil.get(host);
    return until != null && now() < until;
  }

  function status() {
    let until = null;
    for (const [host, u] of pausedUntil) {
      if (isPaused(host) && (until == null || u > until)) until = u;
    }
    return { paused: until != null, until };
  }

  return { note, isPaused, status };
}

// wait() resolves in call order, each at least `gapMs` after the previous
// one resolved. Shared by every loop that should count against the same
// budget (one pacer = one combined request rate).
function createPacer(gapMs, { now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let tail = Promise.resolve();
  let last = -Infinity;
  return {
    wait() {
      const turn = tail.then(async () => {
        const delay = last + gapMs - now();
        if (delay > 0) await sleep(delay);
        last = now();
      });
      tail = turn;
      return turn;
    },
  };
}

module.exports = { createPanelGuard, createPacer };
