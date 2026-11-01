// Regression: the TV Guide was empty because prewarmEpg's regex required
// `<programme start="…" stop="…" channel="…">` exactly, and the panel
// writes a space before `>` — 0 of ~196k programmes matched. Worse, the
// empty result was saved with a fresh builtAt, so it stuck for 24h.
//
// Two layers, mirroring panel-guard.test.js:
//   1. Unit tests on lib/xmltv.js.
//   2. A static scan of server.js proving it's wired in.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { parseXmltv, xmltvToMs, decodeXmlEntities } = require("../lib/xmltv");

// Verbatim shape of the real feed (cf.stream4ktv.cc, 2026-11-01).
const REAL = '<?xml version="1.0" encoding="utf-8" ?><!DOCTYPE tv SYSTEM "xmltv.dtd"><tv generator-info-name="8K">'
  + '<channel id="100NLTV.nl"><display-name>NL: 100% NL</display-name></channel>'
  + '<programme start="20261031210000 +0100" stop="20261031230000 +0100" channel="100NLTV.nl" ><title>100% Relax</title><desc>Een ontspannende muziekmix.</desc></programme>'
  + '<programme start="20261031180000 +0100" stop="20261031210000 +0100" channel="100NLTV.nl" ><title>100% De muziek van Nederland</title><desc>Non-stop.</desc></programme>'
  + '<programme start="20261031230000 +0100" stop="20261101060000 +0100" channel="100NLTV.nl" ><title>100% Muzieknacht</title><desc>Nachtelijk programma.</desc></programme>'
  + "</tv>";

test("parses the real feed's tag shape (space before >), sorted by start", () => {
  const { byChannel, total } = parseXmltv(REAL);
  assert.equal(total, 3);
  assert.deepEqual([...byChannel.keys()], ["100NLTV.nl"]);
  const progs = byChannel.get("100NLTV.nl");
  assert.deepEqual(progs.map((p) => p.title), ["100% De muziek van Nederland", "100% Relax", "100% Muzieknacht"]);
  assert.equal(progs[0].start, Date.UTC(2026, 9, 31, 17, 0, 0));
  assert.equal(progs[0].stop, Date.UTC(2026, 9, 31, 20, 0, 0));
  assert.equal(progs[0].desc, "Non-stop.");
});

test("attribute order, quote style and extra attributes don't matter", () => {
  const xml = [
    `<programme channel="a" start="20260101000000 +0000" stop="20260101010000 +0000"><title>one</title></programme>`,
    `<programme start='20260101010000 +0000' stop='20260101020000 +0000' channel='a'><title>two</title></programme>`,
    `<programme start="20260101020000 +0000" stop="20260101030000 +0000" channel="a" catchup-id="9"\n  ><title lang="en">three</title></programme>`,
  ].join("\n");
  const { byChannel, total } = parseXmltv(xml);
  assert.equal(total, 3);
  assert.deepEqual(byChannel.get("a").map((p) => p.title), ["one", "two", "three"]);
});

test("entities are decoded in title, desc and channel id", () => {
  const xml = `<programme start="20260101000000" stop="20260101010000" channel="A&amp;E.us"><title>Tom &amp; Jerry&apos;s &quot;Show&quot;</title><desc>1 &lt; 2 &#38; 3 &gt; 2</desc></programme>`;
  const { byChannel } = parseXmltv(xml);
  const [p] = byChannel.get("A&E.us");
  assert.equal(p.title, `Tom & Jerry's "Show"`);
  assert.equal(p.desc, "1 < 2 & 3 > 2");
});

test("programmes without valid start/stop/channel are skipped", () => {
  const xml = [
    `<programme start="20260101000000" channel="a"><title>no stop</title></programme>`,
    `<programme start="bad" stop="20260101010000" channel="a"><title>bad start</title></programme>`,
    `<programme start="20260101000000" stop="20260101010000"><title>no channel</title></programme>`,
    `<programme start="20260101000000" stop="20260101010000" channel="a"><title>ok</title></programme>`,
  ].join("");
  const { byChannel, total } = parseXmltv(xml);
  assert.equal(total, 1);
  assert.equal(byChannel.get("a")[0].title, "ok");
  assert.equal(byChannel.get("a")[0].desc, "");
});

test("an empty or non-XMLTV body parses to nothing", () => {
  assert.equal(parseXmltv("").total, 0);
  assert.equal(parseXmltv("<html>403 Forbidden</html>").total, 0);
});

test("xmltvToMs applies the UTC offset", () => {
  assert.equal(xmltvToMs("20261031180000 +0100"), Date.UTC(2026, 9, 31, 17, 0, 0));
  assert.equal(xmltvToMs("20261031180000 -0500"), Date.UTC(2026, 9, 31, 23, 0, 0));
  assert.equal(xmltvToMs("20261031180000"), Date.UTC(2026, 9, 31, 18, 0, 0));
  assert.equal(xmltvToMs(""), 0);
  assert.equal(decodeXmlEntities("a&amp;b"), "a&b");
});

const SERVER = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");

test("prewarmEpg uses parseXmltv and won't save an empty parse", () => {
  const start = SERVER.indexOf("async function prewarmEpg(");
  const b = SERVER.slice(start, SERVER.indexOf("\n}\n", start));
  assert.match(b, /parseXmltv\(text\)/);
  assert.doesNotMatch(SERVER, /<programme start="\(\[\^"\]\+\)" stop=/, "old exact-layout regex is gone");
  const guard = b.indexOf("total === 0");
  assert.ok(guard > 0, "has an empty-parse guard");
  assert.ok(guard < b.indexOf("saveEpgIndexToDisk("), "guard precedes the save");
  assert.ok(guard < b.indexOf("epgIndex.clear()"), "guard precedes wiping the in-memory index");
});
