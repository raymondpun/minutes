# Review Findings — Network retries (#6), drafting on a cold instance (#5), pre-send booking (#21)

Both reviews ran in parallel on `git diff 8d2eeff..3a37c01` (develop to the first fix). The code reviewer
worked in its own worktree pinned to 3a37c01, ran the full suite (EXIT=0, no network) and mutation-checked
the #5 tests; the security reviewer read the diff at that commit without building.

No API or data format changes, so there is no contract file for this PR.

## Investigation (debugger)

- **#6:** `isRetryable` in `server/src/gemini.ts` only read `err.message` when there was no HTTP status. The
  real `@google/genai` 1.52 SDK rethrows Node's fetch errors unchanged: a `TypeError` "fetch failed" or
  "terminated" with the reason only in `cause.code`. So one dropped connection failed the stage. Proven with
  the real SDK against a loopback server. All 11 model call sites go through this one function.
- **#5:** already fixed by PR #10 (83d42d7 restores the documents at the start of `runDrafting`, dc1fb08 fetches
  the adopted stage's documents on resume), the day after the issue was filed. This PR adds five regression
  tests (`server/scripts/spend.mjs`, "drafting on a cold instance (#5)"), including the reported case: a cold
  start restores only the index and the boot scan resumes the draft. Removing the fix makes them fail with the
  reported message.

## Code Review

### 🔴 Must Fix
- None.

### 🟡 Should Fix
- **Errors with an unfamiliar code skipped the old message check.** gaxios turns a sign-in-token timeout into
  `code: 'TimeoutError'`, "The operation was aborted due to timeout", which used to be retried and no longer
  was. → Fixed in 8888426: known codes decide, a never-retry set fails at once, anything else falls back to
  the message check.
- **The error code added to the final error message was untested.** → Test added in the follow-up test commit.

### 🟢 Suggestions
- **The cause walk could throw on odd error objects** (a throwing `cause` getter, an AggregateError listing
  itself). → Fixed in c44c665: visited set, depth and size caps, never throws.
- **The test network blocker used a code that is now retried** (`ENETUNREACH`), so a leaked call would wait
  through four attempts. → Fixed in 42d8fae: `ENETBLOCKED`.
- **The comment did not say why a body timeout is retried but a headers timeout is not.** → Both are no
  longer retried (f25ce1a), with one comment for both.
- **"failed after retries" is printed even when no retry happened.** → Won't fix: wording from before this PR,
  and the tests and docs match on it.

## Security Review

Verdict: approved. Nothing an anonymous caller can trigger; the spend limits still cap every booking;
settlement of a failed call's reservation cannot be skipped; the new error text adds only a Node error code.

### 🔴 Critical
- None.

### 🟠 High
- None.

### 🟡 Medium
- **Retrying connect-phase failures booked the full reservation up to four times for a request Google never
  received**, so a short outage could fill the day or month limit with cost that was never charged (#21, made
  four times worse by #6). → Fixed in 2166c73: `settleError` releases the hold when the failure is provably
  before sending (connection refused, DNS failure, connect timeout, unreachable network). A failure after the
  request may have been sent still books the full reservation. Closes #21.

### 🔵 Low / Informational
- **Low: a body timeout was retried although Google had already answered and billed**, at up to 300 s per
  attempt. → Fixed in f25ce1a: not retried, like a headers timeout.
- **Low: live-text chunks back up in memory during an outage.** → Deferred: already true for Google 429/5xx
  errors before this PR; needs a decision on how many attempts live calls get. Filed as #22.
- **Info: the cause walk on hostile error objects.** → Fixed with the walk caps (c44c665).
- **Info: the test blocker's error became retryable.** → Fixed in 42d8fae.

## Found by the test pass

- **A thrown value that cannot be made into text (an object with no prototype) made the retry check throw**, so
  the caller got a TypeError instead of "failed after retries". Unlikely in practice (the SDK wraps non-errors).
  → Fixed in its own commit, with a test that fails without it.

## Owner-side decision taken during the run

- **A headers timeout (`UND_ERR_HEADERS_TIMEOUT`) is not retried.** The app sets no request timeout, so it means
  undici's 300 s with no answer: Google may still be working on and billing the call, and a repeat would likely
  take as long again at up to four times the cost. Tell us if you want it retried.

## Deferred Items
| Item | Reason deferred | Issue |
|------|----------------|-------|
| Live chunks back up during an outage | Pre-existing for 429/5xx; needs a decision on live retries | #22 |
