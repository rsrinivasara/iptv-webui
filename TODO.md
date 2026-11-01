# TODO

- **Make `POST /api/refresh` owner-only.** It has no `requireOwner` check, so any
  logged-in member can force a full rebuild of the *owner's* panel library
  (probe + every category list + `cache.clear()`). The 10-minute cooldown
  limits how often, but members shouldn't be able to trigger it at all.
  Add `if (!requireOwner(req, res)) return;` (like `/api/admin/reindex-account`)
  and hide the refresh button for non-owners in `public/app.js`.

