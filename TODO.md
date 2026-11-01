# TODO

- **Make `POST /api/refresh` owner-only.** It has no `requireOwner` check, so any
  logged-in member can force a full rebuild of the *owner's* panel library
  (probe + every category list + `cache.clear()`). The 10-minute cooldown
  limits how often, but members shouldn't be able to trigger it at all.
  Add `if (!requireOwner(req, res)) return;` (like `/api/admin/reindex-account`)
  and hide the refresh button for non-owners in `public/app.js`.

- **Fix the EPG (TV Guide) parser — it indexes 0 channels.** `prewarmEpg`
  downloads `xmltv.php` fine (61.5 MB, 3.7s on 2026-11-01) but logs
  `[epg] indexed 0 channels / 0 programmes`, and `data/epg-xmltv.json` is a
  40-byte empty file (already empty on 2026-10-28 under the old 1.8.0 image,
  so it's not new and not VPN-related). Suspect: `PROG_RE` in `server.js`
  only matches `<programme start="…" stop="…" channel="…">` with exactly
  that attribute order and nothing else in the tag; this panel's XMLTV
  likely orders them differently or adds attributes. Grab a sample
  `<programme …>` line from the real feed first, then make the parse
  order-independent and add a fixture test. Until then every guide lookup
  falls back to per-channel `get_simple_data_table` panel calls.
