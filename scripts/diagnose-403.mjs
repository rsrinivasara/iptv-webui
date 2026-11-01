// Diagnose intermittent HTTP 403s from the Xtream panel. Run INSIDE the
// container so it sees the same DNS, egress IP and IPv4/IPv6 routing
// the server does:
//
//   docker exec -i iptv-webui node --input-type=module - < scripts/diagnose-403.mjs
//
// Reads IPTV_HOST / IPTV_USER / IPTV_PASS from the container env (or
// pass HOST=… USER_=… PASS=… in front). The password is never printed.
//
// What it isolates, one variable at a time:
//   1. DNS   — system resolver vs 1.1.1.1 / 8.8.8.8 (stale/poisoned cache?)
//   2. Egress — your public IPv4/IPv6 (flagged/VPN/CGNAT IP?)
//   3. Route — the same request pinned to each resolved IPv4 and IPv6 address
//   4. UA    — the server's Smart-TV UA vs. common IPTV-app UAs
//   5. Redirect — where stream URLs redirect to (token-bound LB hosts)
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";

const HOST = (process.env.HOST || process.env.IPTV_HOST || "").replace(/\/+$/, "");
const USER = process.env.USER_ || process.env.IPTV_USER;
const PASS = process.env.PASS || process.env.IPTV_PASS;
if (!HOST || !USER || !PASS) {
  console.error("need IPTV_HOST, IPTV_USER, IPTV_PASS in env");
  process.exit(1);
}
const mask = (s) => String(s).split(PASS).join("***").split(encodeURIComponent(PASS)).join("***");

const UAS = {
  server:   "Mozilla/5.0 (Linux; Android 12; Smart TV) AppleWebKit/537.36",
  smarters: "IPTVSmartersPro",
  vlc:      "VLC/3.0.20 LibVLC/3.0.20",
  okhttp:   "okhttp/4.12.0",
};

// Raw GET, optionally pinned to one IP (keeps Host header + TLS SNI intact).
function get(url, { ip, ua = UAS.server, timeout = 10_000 } = {}) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const lib = u.protocol === "https:" ? https : http;
    const opts = {
      method: "GET",
      headers: { "User-Agent": ua, Accept: "*/*" },
      timeout,
      agent: false,
    };
    if (ip) {
      const family = ip.includes(":") ? 6 : 4;
      opts.lookup = (_h, o, cb) => (o && o.all ? cb(null, [{ address: ip, family }]) : cb(null, ip, family));
    }
    const t0 = Date.now();
    const req = lib.request(u, opts, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d) => { if (body.length < 400) body += d; });
      res.on("end", () => resolve({
        status: res.statusCode,
        ms: Date.now() - t0,
        remote: res.socket?.remoteAddress,
        server: res.headers.server,
        cfRay: res.headers["cf-ray"],
        location: res.headers.location,
        body: body.slice(0, 400).replace(/\s+/g, " "),
      }));
      // Stream bodies never end — stop after the first chunk.
      res.once("data", () => setTimeout(() => res.destroy(), 300));
      res.on("close", () => resolve({ status: res.statusCode, ms: Date.now() - t0, remote: res.socket?.remoteAddress, server: res.headers.server, cfRay: res.headers["cf-ray"], location: res.headers.location, body: body.slice(0, 400).replace(/\s+/g, " ") }));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (e) => resolve({ error: e.code || e.message, ms: Date.now() - t0 }));
    req.end();
  });
}

const fmt = (r) => r.error
  ? `ERROR ${r.error} (${r.ms}ms)`
  : `HTTP ${r.status} via ${r.remote} ${r.ms}ms server=${r.server || "-"}${r.cfRay ? " cf-ray=" + r.cfRay : ""}${r.location ? "\n        → " + mask(r.location) : ""}${r.status >= 400 && r.body ? "\n        body: " + mask(r.body) : ""}`;

const section = (t) => console.log(`\n=== ${t} ===`);
const hostname = new URL(HOST).hostname;

section("resolver config");
try { console.log(fs.readFileSync("/etc/resolv.conf", "utf8").trim()); } catch { console.log("(no /etc/resolv.conf)"); }

section(`DNS for ${hostname}`);
const sys = await dns.promises.lookup(hostname, { all: true }).catch((e) => e);
console.log("system (what the server uses):", Array.isArray(sys) ? sys.map((a) => a.address).join(", ") : sys.code);
const resolved = new Set(Array.isArray(sys) ? sys.map((a) => a.address) : []);
for (const ns of ["1.1.1.1", "8.8.8.8"]) {
  const r = new dns.promises.Resolver({ timeout: 4000, tries: 1 });
  r.setServers([ns]);
  const v4 = await r.resolve4(hostname, { ttl: true }).catch((e) => e.code);
  const v6 = await r.resolve6(hostname).catch((e) => e.code);
  const v4s = Array.isArray(v4) ? v4.map((a) => `${a.address} (ttl ${a.ttl}s)`).join(", ") : v4;
  console.log(`${ns.padEnd(8)}: A=${v4s}  AAAA=${Array.isArray(v6) ? v6.join(", ") : v6}`);
  if (Array.isArray(v4)) v4.forEach((a) => resolved.add(a.address));
  if (Array.isArray(v6)) v6.forEach((a) => resolved.add(a));
}

section("public egress IP");
let haveV6 = false;
for (const [label, url] of [["IPv4", "https://api4.ipify.org"], ["IPv6", "https://api6.ipify.org"]]) {
  const r = await get(url, { ua: "curl/8" });
  console.log(`${label}: ${r.error ? r.error : r.body}`);
  if (label === "IPv6") haveV6 = !r.error;
}
// No IPv6 route: pinning to an AAAA address can only fail (and Node
// throws that on the socket, not the request).
const pinTargets = [...resolved].filter((ip) => haveV6 || !ip.includes(":"));

const apiUrl = `${HOST}/player_api.php?username=${encodeURIComponent(USER)}&password=${encodeURIComponent(PASS)}`;

section("panel auth via system DNS");
const auth = await get(apiUrl);
console.log(fmt(auth));
let info = null;
try {
  // Re-fetch fully (get() truncates bodies) to read user_info.
  const res = await fetch(apiUrl, { headers: { "User-Agent": UAS.server } });
  info = (await res.json()).user_info;
  console.log(`auth=${info.auth} status=${info.status} active_cons=${info.active_cons}/${info.max_connections} exp=${info.exp_date ? new Date(info.exp_date * 1000).toISOString().slice(0, 10) : "-"}`);
  if (Number(info.active_cons) >= Number(info.max_connections)) {
    console.log("!! connection cap is full — the panel will 403 new streams until a slot frees");
  }
} catch (e) { console.log("could not parse user_info:", e.message); }

section("panel auth pinned to each resolved IP");
for (const ip of pinTargets) console.log(`${ip.padEnd(40)} ${fmt(await get(apiUrl, { ip }))}`);

section("live stream URL — User-Agent comparison");
let streamId = null;
try {
  const cats = await (await fetch(`${apiUrl}&action=get_live_categories`, { headers: { "User-Agent": UAS.server } })).json();
  const list = await (await fetch(`${apiUrl}&action=get_live_streams&category_id=${cats[0].category_id}`, { headers: { "User-Agent": UAS.server } })).json();
  streamId = list[0]?.stream_id;
} catch (e) { console.log("could not pick a stream:", e.message); }
if (streamId) {
  const sUrl = `${HOST}/live/${encodeURIComponent(USER)}/${encodeURIComponent(PASS)}/${streamId}.m3u8`;
  for (const [name, ua] of Object.entries(UAS)) {
    console.log(`${name.padEnd(9)} ${fmt(await get(sUrl, { ua }))}`);
    await new Promise((r) => setTimeout(r, 1500)); // let the panel release the slot
  }
  section("live stream URL pinned to each resolved IP");
  for (const ip of pinTargets) {
    console.log(`${ip.padEnd(40)} ${fmt(await get(sUrl, { ip }))}`);
    await new Promise((r) => setTimeout(r, 1500));
  }
}
console.log("\ndone");
