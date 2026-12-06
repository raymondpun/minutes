# Review Findings: deleted meetings stay deleted (#9), abandoned uploads are cleared (#13)

This change had three review rounds. Each round ran a code review and a security review in
parallel. Each reviewer worked in its own worktree, pinned to the commit under review, and
confirmed that commit before starting. Every finding below cites `file:line` from the real diff.

| Round | Diff reviewed | Result |
|---|---|---|
| 1 | `6cb47d4..41df4ac` | the first fix and its tests |
| 2 | `41df4ac..b73a588` | the fixes from round 1 |
| 3 | `b73a588..5abd788` | the small fixes from round 2's findings, covered by the tests in the PR. They were not re-reviewed |

Full suite at round 2: exit 0. Pass counts: units 127, pipeline 274, spend 251, upload 507,
smoke 35. The web build exits 0.

## Code review

### 🔴 Must Fix

None, in either round.

### 🟡 Should Fix

**Round 1**
- **A delete that failed with 503 could still remove the meeting's objects from the bucket.**
  Proven by a probe. `writeUnlessDeleted` deleted any write that landed while the id was marked.
  The mark was set before the tombstone write and cleared again if that write failed. So a
  heartbeat's `meta.json` could vanish from a meeting the person was told was kept. Refused work
  was also never recorded.
  → **Fixed in 2b47988.** A delete now has two states: `deleting` refuses new writes and paid
  calls, and `deleted` is set only once the tombstone is confirmed. Writes that land are removed
  only after that. Refused work is recorded as `STOPPED_FOR_DELETE` when the delete fails, and
  any archive that was refused is made up afterwards.
- **The sweep's check for "held by another instance" read only the local meta.** The local file
  never shows another instance's lease.
  → **Fixed in d371614.** `archivedCopyAllows` reads the archived `meta.json` first. The sweep acts
  only if that copy agrees with the local one (status, stage, run, consent, no foreign lease)
  and is not newer than it.
- **The sweep removed `audio.pcm` on a size match alone when the object had no MD5.**
  → **Fixed in fea6f8b.** The sweep calls `audioMatchesFile` in a strict mode. Other callers keep
  the size-only rule, which only decides whether to skip an upload.
- **DELETE wrote a tombstone for any well-formed id.** Raised by both reviews; see the security
  review below.

**Round 2**
- **`recordFailure` waited for the whole delete, bucket cleanup included.** It held the meeting's
  claim and one of the 2 run slots meanwhile, so other people got "too many runs".
  → **Fixed in bebad13.** `recordFailure` now waits on `store.deletingDecided(id)`, which settles
  as soon as the meeting leaves `deleting`. It never rejects, and it waits out a second DELETE.

### 🟢 Suggestions

**Round 1**
- **A failed listing of `deleted/` threw away the meeting index at boot.** → **Fixed in 11dba73.**
  The boot restore now checks each meeting's tombstone instead, and leaves a meeting out if
  that check also fails.
- **A tombstoned meeting's local folder could survive and still be served.** → **Fixed in
  42bbc3f.** `restoreMeeting` removes the leftover folder, and `GET /api/meetings` leaves out
  deleted ids.
- **`restoreMeeting` makes one more bucket `exists()` call on each GET of a meeting.** → **Won't
  fix.** It is one call next to the up to 8 the GET already makes when documents are missing,
  and Cloud Run runs one instance.
- **A retention of 1 day could expire the bucket copy just as the sweep removed the local copy.**
  → **Fixed in 93941cd.** The sweep keeps local audio whose bucket copy expires within
  `UPLOAD_ABANDON_HOURS`.
- **Redundant `store.deleteUpload` before `startAgain`.** → **Fixed in 837152f.**
- **Files over 400 lines grew** (`index.ts`, `upload.ts`, `gcs.ts`). → **Partly done.** The delete
  flow moved to the new `server/src/meeting-delete.ts` (f05a9e9). The rest is **deferred to
  #26.**
- **The fake bucket's `deleteFiles` is unused.** → **Won't fix.** It mirrors the real client, so a
  future caller is covered.

**Round 2**
- **`deleteSettled` could reject** when removing the folder failed (EACCES). Proven by a probe.
  → **Fixed in bebad13:** `deletingDecided` never rejects.
- **"Kept" was said even when the bucket could not confirm either way.** → **Fixed in 65cabe5:**
  that case answers with "could not be deleted just now". Also fixed in 5abd788:
  `STOPPED_FOR_DELETE` no longer promises the meeting was kept.
- **`recordFailure` waited only once.** → **Fixed in bebad13** (it loops while the meeting is still
  `deleting`).
- **The sweep checks, then writes, with a gap between** (the archive write does not check the
  generation it read). → **Deferred to #25.** It needs a second instance writing within
  milliseconds.
- **A meeting that moved on elsewhere is never swept on this instance.** This is the safe
  direction, but it leaks. → **Deferred to #25.**
- **The sweep read the bucket object's metadata twice and hashed the file before the cheap expiry
  check.** → **Fixed in e62f714.**
- **The sweep's log could report a removal that failed.** → **Fixed in 568463b.**
- **Files over 400 lines** (`upload.ts`, `gcs.ts`, `store.ts`). → **Deferred to #26.**

## Security Review

### 🔴 Critical

None.

### 🟠 High

None.

### 🟡 Medium

**Round 1**
- **DELETE wrote a tombstone and a permanent memory entry for any id matching
  `/^[a-z0-9-]{6,64}$/`.** With no sign-in, anyone could grow `deleted/` and memory without
  limit, and every boot lists `deleted/` in full.
  → **Fixed in 7ed8f38.** The id must pass `isMeetingId`, and the meeting must exist somewhere:
  a local `meta.json`, an object under `meetings/<id>/`, or a tombstone already there.
  Otherwise the answer is 404 and nothing is written or marked. `createMeeting` also picks a
  new id if the random one is deleted or being deleted.
- **A 503 "kept" could leave a tombstone that later deleted the kept meeting.** This happens when
  the write times out on our side but lands.
  → **Fixed in 09091d2.** After a failed write, the route checks whether the tombstone exists;
  if it does, the delete went through. Also fixed in 65cabe5: the wording when the bucket cannot
  confirm either way.

### 🔵 Low / Informational

**Round 1**
- **The sweep accepted a bucket copy with no MD5, and did not consider expiry.** → **Fixed in
  fea6f8b and 93941cd.**
- **A failed DELETE disturbed work in flight, and two DELETEs at once could undo each other.**
  → **Fixed in 2b47988 and 494d74d.** Two DELETEs of the same id share one attempt.

**Round 2** (verdict: approve, no Critical, High or Medium findings)
- **A tombstone that lands after the follow-up check said "absent"** can still delete a meeting
  the person was told was kept. It needs a bucket fault. → **Deferred to #25.**
- **The sweep trusts `RETAIN_AUDIO_DAYS` rather than reading the bucket's lifecycle rule.**
  `deploy.sh` sets both from the same value. → **Deferred to #25.** DEPLOY.md now says to keep
  them consistent.
- **A failed folder removal made every waiting stage fail too** (noisy log only). → **Fixed in
  bebad13.**

## Deferred Items

| Item | Reason deferred | Issue |
|---|---|---|
| A tombstone landing late; the sweep's check-then-write gap; meetings that moved on elsewhere never swept; the lifecycle rule not read; another instance not seeing a delete | Each needs a bucket fault or a second instance; Cloud Run runs at most 1 instance today | #25 |
| Split `index.ts`, `upload.ts`, `gcs.ts`, `store.ts` | A move-only refactor across many files, better reviewed on its own | #26 |

## Found along the way (filed, not in this PR)

| Item | Issue |
|---|---|
| A phone call during a recording can stop capture silently on iPhone, or leave a gap | #27 |
| Watch a recording live, read only (owner's request) | #24 |
