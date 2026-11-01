"use strict";

// XMLTV parsing for the panel's xmltv.php bulk EPG.
//
// Single-pass regex scan rather than a SAX parser: the feed is 60+ MB
// and well-formed enough that this is dramatically faster and needs no
// dependency. It must not assume an exact tag layout, though — the
// panel writes `<programme start="…" stop="…" channel="…" >` (note the
// space before `>`), which an exact-layout regex matched 0 of ~196k
// times, leaving the TV Guide empty. Attributes are read in any order,
// with either quote style, alongside extra ones (catchup-id, …).

function xmltvToMs(str) {
  if (!str || str.length < 14) return 0;
  const y  = +str.slice(0, 4);
  const mo = +str.slice(4, 6) - 1;
  const d  = +str.slice(6, 8);
  const h  = +str.slice(8, 10);
  const mi = +str.slice(10, 12);
  const s  = +str.slice(12, 14);
  let ms = Date.UTC(y, mo, d, h, mi, s);
  const tz = /([+-])(\d{2})(\d{2})\s*$/.exec(str);
  if (tz) {
    const sign = tz[1] === "+" ? 1 : -1;
    ms -= sign * ((+tz[2]) * 60 + (+tz[3])) * 60 * 1000;
  }
  return ms;
}

function decodeXmlEntities(s) {
  return String(s)
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));
}

function parseAttrs(src) {
  const out = {};
  const re = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(src)) !== null) out[m[1]] = m[2] !== undefined ? m[2] : m[3];
  return out;
}

// → { byChannel: Map<channelId, [{ start, stop, title, desc }]>, total }
// Each channel's list is sorted by start (readers binary-walk it).
function parseXmltv(text) {
  const PROG_RE  = /<programme\b([^>]*)>([\s\S]*?)<\/programme>/g;
  const TITLE_RE = /<title[^>]*>([\s\S]*?)<\/title>/;
  const DESC_RE  = /<desc[^>]*>([\s\S]*?)<\/desc>/;
  const byChannel = new Map();
  let total = 0;
  let m;
  while ((m = PROG_RE.exec(text)) !== null) {
    const a = parseAttrs(m[1]);
    const start = xmltvToMs(a.start);
    const stop  = xmltvToMs(a.stop);
    if (!start || !stop) continue;
    const channelId = a.channel ? decodeXmlEntities(a.channel) : "";
    if (!channelId) continue;
    const body = m[2];
    const tM = TITLE_RE.exec(body);
    const dM = DESC_RE.exec(body);
    const arr = byChannel.get(channelId) || [];
    arr.push({
      start,
      stop,
      title: tM ? decodeXmlEntities(tM[1].trim()) : "",
      desc:  dM ? decodeXmlEntities(dM[1].trim()) : "",
    });
    byChannel.set(channelId, arr);
    total++;
  }
  for (const arr of byChannel.values()) arr.sort((x, y) => x.start - y.start);
  return { byChannel, total };
}

module.exports = { parseXmltv, xmltvToMs, decodeXmlEntities };
