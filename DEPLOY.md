# Deploying to Google Cloud

Start to finish, about 25 minutes. Most of it is waiting for the first build.

**You do not need to install anything.** The whole deployment runs in Cloud
Shell — a terminal in your browser with `gcloud`, Node and git already there,
already signed in as you. Nothing is cloned to your laptop and nothing is
installed on it.

**There are no API keys in this app.** If you are looking for where to paste a
secret, there isn't one — see [Secrets](#secrets) for why.

---

## Contents

- [Part 1 — Set up the project](#part-1--set-up-the-project) *(console + Cloud Shell)*
- [Part 2 — Deploy](#part-2--deploy) *(Cloud Shell)*
- [Part 3 — Prove it works](#part-3--prove-it-works) *(no terminal needed)*
- [Part 4 — Put it on your phone](#part-4--put-it-on-your-phone)
- [Part 5 — Deploy automatically on every push](#part-5--deploy-automatically-on-every-push) *(optional)*
- [Environment variables](#environment-variables)
- [Uploaded recordings on Cloud Run](#uploaded-recordings-on-cloud-run) *(ffmpeg, the node user, memory)*
- [Secrets](#secrets)
- [Locking it down](#locking-it-down)
- [Updating and rolling back](#updating-and-rolling-back)
- [Watching the cost](#watching-the-cost)
- [Troubleshooting](#troubleshooting)
- [Tearing it down](#tearing-it-down)

---

# Part 1 — Set up the project

## 1.1 Create the project

If you already ran `gcloud projects create`, you have this. Otherwise, easiest
in the console: [console.cloud.google.com/projectcreate](https://console.cloud.google.com/projectcreate).

Note the **project ID** (like `ray-minutes-app`), not the display name.

> **"My project isn't in `gcloud projects list`"** — normal. That list is
> eventually consistent and lags by a minute or two after creation. Confirm it
> exists with `gcloud projects describe ray-minutes-app`, which is immediate.
>
> **"I can't find the project in the console"** — a project created from the CLI
> without `--organization` has **no parent organization**, and the console's
> project picker filters by organization by default. It is not missing, it is
> outside the filter. Switch the scope dropdown in the picker to **No
> organization**, or skip the picker with a URL that pins the project:
> `https://console.cloud.google.com/run?project=ray-minutes-app`
>
> **"lacks an 'environment' tag"** — advisory, not an error. Ignore it.

> **Worth deciding now, if this is for work.** A project with no organization
> belongs to the Google account that created it, not to a company. For an app
> that stores recordings and minutes of board meetings, that is a governance
> question: if that account is lost or closed, so is the archive. Projects can
> be moved into an organization later (`gcloud beta projects move`), but it is
> easier to decide before there is anything in it worth keeping.

## 1.2 Link billing — and verify it

Do this in the console:
[console.cloud.google.com/billing](https://console.cloud.google.com/billing) →
select the project → link a billing account.

**Verify it actually took.** In Cloud Shell (see 1.3) or anywhere with gcloud:

```bash
gcloud billing projects describe ray-minutes-app
```

You need `billingEnabled: true`. Be fussy here: **Vertex serves nothing without
billing**, and the failure later is an opaque `PERMISSION_DENIED` that looks
like an IAM problem. Two minutes now saves half an hour chasing the wrong thing.

## 1.3 Open Cloud Shell

Go to **[shell.cloud.google.com](https://shell.cloud.google.com)**, or click the
`>_` icon in the top right of any Google Cloud console page.

You get a terminal in the browser, already authenticated as your Google account,
with `gcloud`, `git`, Node and npm installed. It has a 5 GB home directory that
persists between sessions.

Set your project:

```bash
gcloud config set project ray-minutes-app
```

## 1.4 Enable the APIs

```bash
gcloud services enable \
  run.googleapis.com \
  aiplatform.googleapis.com \
  cloudbuild.googleapis.com \
  storage.googleapis.com \
  artifactregistry.googleapis.com
```

Takes a minute. If this errors about billing, go back to 1.2.

## 1.5 Create the storage bucket

Optional, but do it. Without a bucket:

- Meetings over ~5½ minutes are transcribed in segments, and speaker labels drift
  across every seam.
- **Nothing survives a restart**, and with scale-to-zero that is between every
  meeting. Your history disappears.
- The record of AI spending is lost at every restart too, so the
  [spending limits](README.md#spending-limits) start again from zero each time.
- Audio is kept only on the instance, so the play buttons under each quote stop
  working when it is replaced.
- An uploaded recording has to be uploaded again after any restart between
  the upload and the end of the read-through.

Bucket names are globally unique, so prefix with your project ID:

```bash
gcloud storage buckets create gs://ray-minutes-app-recordings \
  --location=europe-west1 \
  --uniform-bucket-level-access
```

Use the same region for the bucket and the service. **Vertex is configured
separately** — see [Two locations, not one](#23-two-locations-not-one).

---

# Part 2 — Deploy

All of this is in Cloud Shell.

## 2.1 Get the code

The repository is private, so Cloud Shell needs permission to read it.

```bash
gh auth login
```

Choose **GitHub.com** → **HTTPS** → **Login with a web browser**, and follow the
code it gives you. Then:

```bash
gh repo clone raymondpun/minutes -- -b develop
cd minutes
```

<details>
<summary>If <code>gh</code> is unavailable</summary>

Create a personal access token at
[github.com/settings/tokens](https://github.com/settings/tokens) with `repo`
scope, then:

```bash
git clone -b develop https://github.com/raymondpun/minutes.git
# Username: your github username
# Password: paste the token (not your GitHub password)
```
</details>

> **The code is on `develop`, not `main`.** `main` is an empty commit that only
> exists as a pull-request base. The `-b develop` above is not optional.

## 2.2 Deploy

**No `npm install`. Nothing is built here.**

`deploy.sh` runs `gcloud run deploy --source .`, which tars this directory,
sends it to **Cloud Build**, and the container is built there from the
`Dockerfile` — which runs `npm ci` inside the image. Cloud Shell is only doing
the upload. (`.gcloudignore` keeps `node_modules`, `data/` and `.env` out of
that upload.)

```bash
export GCS_BUCKET=ray-minutes-app-recordings
export RETAIN_AUDIO_DAYS=30

./deploy.sh ray-minutes-app europe-west1
```

The second argument is the **Cloud Run region** — where the container and the
bucket live. Vertex is separate and defaults to the global endpoint; see below.

First build 5–10 minutes; later ones 2–3. Cloud Shell will ask you to
**Authorize** the first `gcloud` call — click it.

The script:

1. Enables any APIs still missing
2. Creates a service account `minutes-run@…`. **The app runs as this, not as
   you** — it can call Vertex and touch that one bucket, nothing else
3. Grants it `roles/aiplatform.user` and `roles/storage.objectAdmin` on the bucket
4. Sets a **bucket lifecycle rule** matching `RETAIN_AUDIO_DAYS`, so deleting old
   recordings is enforced by Cloud Storage rather than by the app remembering to
5. Passes the configuration to the service with `--set-env-vars`, which replaces
   **every** env var already on it — see
   [Environment variables](#environment-variables)
6. Builds and deploys, with `--allow-unauthenticated`, which makes the URL public
7. Prints your HTTPS URL

**Then make the service private again.** The owner keeps it private until the
app has a login, because anyone who can open it can use up the monthly AI
budget. `deploy.sh` adds public access back on every run, so do this after
every run of it — see [Locking it down](#locking-it-down):

```bash
gcloud run services remove-iam-policy-binding minutes --region europe-west1 \
  --member=allUsers --role=roles/run.invoker
```

**What the lifecycle rule leaves alone.** The rule matches only names ending in
`audio.wav`. When a meeting is deleted, the app writes a marker,
`deleted/<meeting-id>`, holding only the time of the delete
([Deleting a meeting](README.md#deleting-a-meeting)). Every restore checks for
it. The markers are a few dozen bytes each and never expire. **Do not remove
them by hand.** Without its marker, anything of a deleted meeting still under
`meetings/<id>/` can be restored, and the meeting comes back.

**If you edit the lifecycle rule by hand**, keep its age equal to
`RETAIN_AUDIO_DAYS` on the service. The app never reads the rule. The
[abandoned-upload sweep](README.md#abandoned-uploads-are-cleared) uses
`RETAIN_AUDIO_DAYS` to judge when the bucket's copy of an unconfirmed recording
expires, and removes the local copy only when the bucket's copy will last
beyond the next `UPLOAD_ABANDON_HOURS`. A rule shorter than
`RETAIN_AUDIO_DAYS` can remove the bucket's copy after the local one has gone,
and **Process recording** then sends the person back to choose the same file
again. Issue #25 tracks reading the rule directly.

## 2.3 Two locations, not one

These are different settings and conflating them will bite you:

| | Value | What it controls |
| --- | --- | --- |
| **Cloud Run region** | `europe-west1` | Where the container runs and the bucket lives. Must be a real region. |
| **`GOOGLE_CLOUD_LOCATION`** | `global` | Where Vertex serves the models from. |

**Why they differ.** The default models, `gemini-3.5-flash-lite` and
`gemini-3.8-flash`, are both on Vertex's **global endpoint**. They are also
listed on the `us` and `eu` multi-regions, but neither is listed for
`europe-west1` as a single region (checked 1 December 2026). `global` and `eu`
are not valid Cloud Run regions, so one variable cannot be both — `deploy.sh`
keeps them apart.

**The trade-off, stated plainly.** Your service and your recordings stay in
`europe-west1`. Inference on the global endpoint **may happen outside the EU**.
If you chose Belgium for data residency rather than latency, that matters.

**To use the EU multi-region instead — untested here.** It costs 10% more per
token. Check it first, before it touches the service. In Cloud Shell, in the
`minutes` folder:

```bash
npm install
GOOGLE_CLOUD_PROJECT=ray-minutes-app GOOGLE_CLOUD_LOCATION=eu npm run check
```

If it ends with `Ready.`, switch the service:

```bash
gcloud run services update minutes --region europe-west1 \
  --update-env-vars GOOGLE_CLOUD_LOCATION=eu
```

`deploy.sh` sets the location back to `global` unless you tell it otherwise, so
from then on deploy with `VERTEX_LOCATION=eu ./deploy.sh ...`.

> **Do not set `GOOGLE_CLOUD_LOCATION=europe-west1` with the default models.**
> Every stage must use a model served at that location, `MODEL_IDENTIFY`
> included. If that one is missed, a meeting fails at the speaker names, after
> the transcription has already been paid for.

## 2.4 Where the configuration actually lives

There are two separate channels, and confusing them is the easiest mistake here:

| | Read by | Set how | Reaches Cloud Run? |
| --- | --- | --- | --- |
| **Service env vars** | the deployed app | `--set-env-vars` in `deploy.sh`, or `gcloud run services update` | **Yes — this is the real config** |
| **`.env` file** | `npm run check` / `npm run dev` on whatever machine you are sitting at | editing the file | **No.** Excluded by `.gcloudignore` |

So the parameters are set **on the Cloud Run instance**, by `deploy.sh`. You do
not need a `.env` at all to run the service.

See what the service is actually running with:

```bash
gcloud run services describe minutes --region europe-west1 \
  --format='value(spec.template.spec.containers[0].env)'
```

Change one without redeploying — this restarts the service with the new value:

```bash
gcloud run services update minutes --region europe-west1 \
  --update-env-vars RETAIN_AUDIO_DAYS=0
```

---

# Part 3 — Prove it works

## 3.1 Confirm the config landed

```bash
URL=$(gcloud run services describe minutes --region europe-west1 --format='value(status.url)')
curl -s -H "Authorization: Bearer $(gcloud auth print-identity-token)" $URL/api/health
```

The token is needed because the service is private. Without it the answer is
`403 Forbidden`.

```json
{
  "ok": true,
  "project": "ray-minutes-app",
  "location": "global",
  "models": {
    "live": "gemini-3.5-flash-lite",
    "digest": "gemini-3.5-flash-lite",
    "transcribe": "gemini-3.5-flash-lite",
    "identify": "gemini-3.8-flash",
    "minutes": "gemini-3.8-flash"
  },
  "singlePassTranscription": true,
  "retainAudioDays": 30
}
```

`singlePassTranscription: true` means it found your bucket: a recording of up
to an hour is transcribed in one request, and a longer one in pieces of at most
an hour (`TRANSCRIBE_PIECE_SECONDS`). If that says `false`, `GCS_BUCKET` did
not reach the service — re-export it and redeploy.

If `models` shows anything else, a `MODEL_*` variable is set on the service — see
[Upgrading to a model per stage](#upgrading-to-a-model-per-stage).

## 3.2 Run a two-minute test meeting

> **While the service is private, a phone cannot open it** — it gets
> `403 Forbidden`. Until the app has a login, run this test from a laptop
> through `gcloud run services proxy minutes --region europe-west1`, which
> serves the service at `http://localhost:8080` with your own credentials.
> Whether the proxy carries the audio websocket has not been tested here.

**This is the real test, and it needs no terminal.** Open the URL on your phone,
and record a two-minute meeting with a colleague. Both say your names at the
start, then talk normally — ideally about something with a number and a decision
in it. Press stop and read what comes out.

That exercises the entire path — microphone, streaming, live transcription,
roll-call detection, diarization, speaker naming, drafting — in exactly the
conditions a real meeting will. Nothing simulated.

**What to look at in the result:**

- Is the Cantonese written as spoken (係 唔係 嘅 咗), or converted to 書面語
  (是 不是 的 了)? The second is a prompt problem, and it destroys the
  transcript's value as evidence.
- Did each voice get the right name?
- Does the "to verify before sign-off" list make sense?

**Do this before a meeting that matters.** It is the only thing that tells you
whether the model actually holds Cantonese on your voices, in your room.

**Or test with a recording.** Record two minutes on your phone, then on the
laptop choose New meeting → **Use a recording** and upload the file. This needs
no microphone and no websocket, only ordinary requests, and also proves that
`ffmpeg` is in the image: the confirm screen appears only after the file has
been converted. Whether the proxy carries the upload's 8 MiB pieces has not
been tested here. See
[Using a recording in the README](README.md#using-a-recording).

## 3.3 If something fails — the diagnostic script

Only needed when 3.1 or 3.2 goes wrong. This one *does* run Node locally, which
is why it needs `npm install` and a `.env`:

```bash
npm install

cat > .env <<'EOF'
GOOGLE_CLOUD_PROJECT=ray-minutes-app
GOOGLE_CLOUD_LOCATION=global
GCS_BUCKET=ray-minutes-app-recordings
EOF

npm run check
```

If the service sets any `MODEL_*` variables or a different location, put the same
values in this `.env`, or the script checks models the service does not use.

It isolates each layer separately — credentials, every distinct configured model
(and thinking level) reachable at your Vertex location, structured output
honoured, audio input accepted, bucket readable and writable — and prints the
likely fix for whichever one failed. Costs a fraction of a cent.

To debug transcription quality specifically, upload a recording via the
terminal's **⋮ menu → Upload → File** and run:

```bash
npm run check -- ~/test.m4a
cat server/preflight-minutes.md
```

That prints the transcript, the name mapping with its evidence, and counts
colloquial Cantonese against 書面語 so drift shows up as a number rather than a
hunch.

# Part 4 — Put it on your phone

> **Not possible while the service is private.** This part applies once the app
> has a login and public access is turned back on. See
> [Locking it down](#locking-it-down).

Open the URL from 2.2 in the phone's browser and add it to the home screen:

- **iPhone:** Share → Add to Home Screen. Must be Safari.
- **Android:** menu → Install app / Add to Home screen.

Running from the home screen stops browser chrome stealing taps mid-meeting.

**iPhone, before a long meeting:** Settings → Display & Brightness → Auto-Lock →
Never. The app takes a wake lock where Safari supports it, but if the screen
locks, capture can stop until you come back to the page, and nothing said
meanwhile is recorded. The app then pauses and marks the gap.

**Any phone:** turn on Do Not Disturb or a Focus mode. A call takes the
microphone in the same way. See
[When a call takes the microphone](README.md#when-a-call-takes-the-microphone).

**First meeting — use a low-stakes one:**

- Fill in the attendee list on the setup screen. Biggest accuracy win available.
- Phone flat in the middle of the table, screen up.
- Watch the live transcript for the first minute. If the person at the far end
  never appears, move the phone — that is the entire reason that screen exists.
- Read the "to verify before sign-off" list at the top of the minutes.

---

# Part 5 — Deploy automatically on every push

Optional. `.github/workflows/deploy.yml` deploys on every push to `main`. It
runs `npm run typecheck` and `npm test`, then `gcloud run deploy --source .`.
It signs in to Google Cloud through Workload Identity Federation, so no key is
stored in GitHub.

Set that up once, in Cloud Shell, in the `minutes` folder, after the first
`./deploy.sh` (it needs the `minutes-run` service account that `deploy.sh`
creates):

```bash
./setup-cicd.sh ray-minutes-app raymondpun/minutes
```

The workflow names the project (`ray-minutes-app`), the region
(`europe-west1`), the identity provider and the deploy account itself. For
another project, put the two values the script prints into `deploy.yml`, and
change the project and region there too.

It passes no env vars and leaves the permissions as they are, so the service
keeps its configuration and stays private. Its last step reads `/api/health`
without a token: while the service is private that answers `403`, and the run
shows as failed even though the deploy went through.

**Nothing runs it yet.** `main` is an empty commit (see [2.1](#21-get-the-code)),
so until the code is on `main`, updating is Part 2 again — still no
`npm install`:

```bash
cd ~/minutes && git pull
export GCS_BUCKET=ray-minutes-app-recordings
./deploy.sh ray-minutes-app europe-west1
```

`./deploy.sh` makes the service public again: run the `remove-iam-policy-binding`
command it prints at the end ([Locking it down](#locking-it-down)).

---

# Environment variables

**None are secret.** `deploy.sh` sets `GOOGLE_CLOUD_PROJECT`,
`GOOGLE_CLOUD_LOCATION` and, when you export a bucket, `GCS_BUCKET` and
`RETAIN_AUDIO_DAYS`. The other app variables use the defaults below unless you
set them on the service yourself.

> **`deploy.sh` removes anything else.** It does not pass `MODEL_*`,
> `SPEND_LIMIT_*`, `RUN_*`, `UPLOAD_*`, `FFMPEG_*`, `FFPROBE_PATH`, `LIVE_*`,
> `DIGEST_INTERVAL_SECONDS`, `ROLL_CALL_MAX_SECONDS`,
> `TRANSCRIBE_PIECE_SECONDS` or `CORS_ORIGINS`, and its `--set-env-vars` replaces all existing env
> vars. Any you set by hand are gone after the next `./deploy.sh` and have to be
> set again; until then the defaults below apply. Its location comes from
> `VERTEX_LOCATION`, `global` if unset. The GitHub Actions deploy and a plain
> `gcloud run deploy` keep the env vars the service already has.

| Variable | Default | What it does |
| --- | --- | --- |
| `GOOGLE_CLOUD_PROJECT` | *required* | Which project to bill and call |
| `GOOGLE_CLOUD_LOCATION` | `global` | Where **Vertex** serves the model. Not the Cloud Run region |
| `CLOUD_RUN_REGION` | `europe-west1` | Where the container and bucket live. Set as `deploy.sh`'s second argument |
| `GCS_BUCKET` | *unset* | Single-pass transcription, durable history, audio retention |
| `RETAIN_AUDIO_DAYS` | `30` | `0` = delete at draft · `N` = N days · `forever` = keep, tiered to colder storage |
| `MODEL_LIVE` | `gemini-3.5-flash-lite` | Live transcript |
| `MODEL_DIGEST` | `gemini-3.5-flash-lite` | The rolling summary, and roll call detection |
| `MODEL_TRANSCRIBE` | `gemini-3.5-flash-lite` | The authoritative transcript. `gemini-3.8-flash` adds about $0.43 per two-hour meeting from January 2027 |
| `MODEL_IDENTIFY` | `gemini-3.8-flash` | Matching voices to names |
| `MODEL_MINUTES` | `gemini-3.8-flash` | Drafting the minutes |
| `LIVE_STEADY_CHUNK_SECONDS` | `60` | Live batching after the mic-check window |
| `DIGEST_INTERVAL_SECONDS` | `300` | How often a summary block is written |
| `ROLL_CALL_MAX_SECONDS` | `240` | Give up waiting for introductions to end |
| `SPEND_LIMIT_MEETING_USD` | `3.90` | Most estimated AI spend for one meeting, in USD at list price. Live text may use half of it. `0` = no AI calls for meetings |
| `SPEND_LIMIT_DAY_USD` | `5.00` | Most estimated AI spend per UTC day. `0` = no AI calls |
| `SPEND_LIMIT_MONTH_USD` | `13.00` | Most estimated AI spend per UTC month. `0` = no AI calls |
| `RUN_HEARTBEAT_SECONDS` | `60` | How often a running transcription or draft writes its heartbeat into `meta.json` |
| `RUN_STALE_SECONDS` | `300` | How old that heartbeat must be before another instance resumes the run |
| `TRANSCRIBE_PIECE_SECONDS` | `3600` | With a bucket, a recording longer than this is transcribed in pieces of at most this length. At least `60` |
| `UPLOAD_MAX_BYTES` | `500000000` | Largest uploaded file, in bytes |
| `UPLOAD_MAX_SECONDS` | `14400` | Longest uploaded recording, in seconds, measured after conversion. Longer is refused, never cut |
| `UPLOAD_MIN_FREE_BYTES` | `500000000` | Free space kept back in `DATA_DIR`; an upload piece or a conversion that would leave less is refused. On Cloud Run this is memory |
| `UPLOAD_ABANDON_HOURS` | `24` | Hours an upload may sit untouched before the sweep clears its files, at start-up and hourly. `0` = never. Unreadable or negative = `24` |
| `FFMPEG_MEMORY_LIMIT_MB` | `1024` | Memory `ffmpeg` and `ffprobe` may reserve, through `prlimit`. `0` = no cap |
| `FFMPEG_PATH` / `FFPROBE_PATH` | `ffmpeg` / `ffprobe` | The programs that check and convert an uploaded recording. The image has both |
| `CORS_ORIGINS` | *unset* | Comma-separated origins allowed to call the API from another origin. Leave it unset on Cloud Run: the server serves the web app itself, from the same origin |

An empty or unreadable `SPEND_LIMIT_*` value means the default, not "no limit".
What the limits count and what happens when one is reached:
[Spending limits in the README](README.md#spending-limits). Resume and the
heartbeat: [When processing is interrupted](README.md#when-processing-is-interrupted).

What the upload limits mean for memory: [Uploaded recordings on Cloud
Run](#uploaded-recordings-on-cloud-run). How the upload works:
[Using a recording in the README](README.md#using-a-recording).

Every `MODEL_*` id must be Gemini 3 or later: the app sets thinking levels, not
token budgets. `MINIMAL` thinking becomes `LOW` on models that reject it. Why
each stage has the model it has: [Models in the README](README.md#models).

Change one without redeploying:

```bash
gcloud run services update minutes --region europe-west1 \
  --update-env-vars RETAIN_AUDIO_DAYS=0
```

See what is currently set:

```bash
gcloud run services describe minutes --region europe-west1 \
  --format='value(spec.template.spec.containers[0].env)'
```

---

# Uploaded recordings on Cloud Run

**Use a recording** runs two programs on files someone else made, and holds
large files on a disk that, on Cloud Run, is memory. The image and the limits
are set up for that.

**ffmpeg and prlimit are in the image.** The `Dockerfile` installs `ffmpeg`
(which brings `ffprobe`) without its recommended packages. `prlimit` is part of
`node:22-slim` already. The server runs both programs through `prlimit`, so
each can reserve at most `FFMPEG_MEMORY_LIMIT_MB` (1024 MB). A file built to
make a decoder allocate gigabytes is stopped rather than taking the instance
down, and the meetings on it with it. Converting ordinary audio needs far less.

**The container runs as `node`, not root.** A flaw in `ffmpeg` should not come
with root in the container. `/app/data` belongs to `node`; the code stays
owned by root and read-only to the server. If you mount a volume at
`/app/data`, the `node` user (uid 1000) must be able to write to it.

**The disk is memory.** Cloud Run keeps the instance's files in its memory, so
everything in `DATA_DIR` counts against the `--memory 2Gi` that `deploy.sh`
sets, alongside Node and the app:

| What | How big |
| --- | --- |
| An uploaded file, until it is converted, or cleared once left unfinished for `UPLOAD_ABANDON_HOURS` | up to `UPLOAD_MAX_BYTES`, 500 MB |
| Its converted audio, until the minutes are drafted, or cleared once left unconfirmed for `UPLOAD_ABANDON_HOURS` if the bucket has the same copy | 32,000 bytes a second: 115 MB an hour, 461 MB for four hours |
| `ffmpeg` while it converts | at most `FFMPEG_MEMORY_LIMIT_MB`, usually far less |
| A meeting being recorded on the same instance | 115 MB an hour |

During a conversion the uploaded file and the converted audio are both there,
so a four-hour, 500 MB upload holds about **1 GB** until the conversion ends
and the uploaded file is deleted.

Two things keep that bounded:

- **One conversion at a time.** `ffprobe` and `ffmpeg` take turns across the
  server, apart from the two run slots for paid work. A second conversion
  waits.
- **A free-space reserve.** Before an upload piece is stored, the free space in
  `DATA_DIR` must cover the rest of the file plus `UPLOAD_MIN_FREE_BYTES`
  (500 MB, about four hours of a live meeting's audio). Before a conversion, it
  must cover the converted audio (the length `ffprobe` read, or four hours
  when it could not read one) plus the same reserve. Otherwise the step is
  refused with "The server does not have enough free space…", and a meeting
  being recorded keeps its room. The check reads the free space the file system
  reports for `DATA_DIR`; whether that tracks the instance's memory limit on
  Cloud Run has not been checked here.

If you raise `UPLOAD_MAX_BYTES` or `UPLOAD_MAX_SECONDS`, raise `--memory` with
them. An abandoned upload holds its memory for up to `UPLOAD_ABANDON_HOURS`
(24) before the sweep clears it; a converted recording nobody confirmed is
cleared only when the bucket holds the same copy
([Abandoned uploads are cleared](README.md#abandoned-uploads-are-cleared)).

Each upload request carries one 8 MiB piece, well under Cloud Run's limit on a
request.

---

# Secrets

**This app has none, by design.**

Vertex AI does not use API keys. It uses **Application Default Credentials**,
so identity comes from the environment rather than a string you paste:

- **In Cloud Shell:** your own Google login, already present.
- **On Cloud Run:** the `minutes-run@…` service account `deploy.sh` created.
  Google injects a token automatically. Nothing is stored anywhere.

There is no key to rotate, none to leak in a screenshot, and nothing in this
repo would be dangerous if it were public. `.env` holds a project ID, locations,
a bucket name, model ids and numbers.

### If you ever do add a real secret

Say you add an integration needing a token. Do **not** put it in
`--set-env-vars`, which is readable by anyone with access to the service.

```bash
# Store it
echo -n "the-actual-secret" | gcloud secrets create my-integration-token \
  --data-file=-

# Let the app read it
gcloud secrets add-iam-policy-binding my-integration-token \
  --member="serviceAccount:minutes-run@ray-minutes-app.iam.gserviceaccount.com" \
  --role="roles/secretmanager.secretAccessor"

# Mount it as an env var
gcloud run services update minutes --region europe-west1 \
  --set-secrets MY_INTEGRATION_TOKEN=my-integration-token:latest
```

It appears as `process.env.MY_INTEGRATION_TOKEN` and never touches the repo or
the service config.

---

# Locking it down

**The owner keeps the service private until the app has a login.** The app has
no login of its own, and every meeting started at the URL spends from the same
monthly AI budget. With public access, anyone who has the URL could start
meetings up to the daily limit each day until the monthly limit is used up, and
after that no meeting gets a transcript or minutes until the next UTC month. The app also holds recordings of
your colleagues.

`deploy.sh` still passes `--allow-unauthenticated`, which gives everyone
(`allUsers`) permission to call the service. Remove it after every run of
`./deploy.sh`:

```bash
gcloud run services remove-iam-policy-binding minutes --region europe-west1 \
  --member=allUsers --role=roles/run.invoker
```

The GitHub Actions deploy and a plain `gcloud run deploy` leave the permissions
as they are.

Check it worked: `curl -s -o /dev/null -w '%{http_code}\n' $URL/api/health`
prints `403`. While it is private, a browser cannot open the app; use
`gcloud run services proxy minutes --region europe-west1` from a laptop (see
[3.2](#32-run-a-two-minute-test-meeting)).

**Leaving it public is not an option while there is no login.** An unguessable
URL is not access control, and the spending limits cap the bill but do not stop
someone else using it up.

Ways to let people in without making it public:

1. **Identity-Aware Proxy**, restricted to your Google account or Workspace
   domain. The proper answer —
   [Cloud Run IAP](https://cloud.google.com/iap/docs/enabling-cloud-run).
   **Test a real recording immediately after enabling it:** IAP authenticates
   browser requests, and this app streams audio over a long-lived WebSocket.
   That combination needs verifying, and I have not been able to verify it.
2. **A login in the app.** Not built yet. Public access goes back on only once
   it exists.

The bucket is already private either way: `--uniform-bucket-level-access` means
only the service account can read the recordings.

---

# Updating and rolling back

```bash
cd ~/minutes && git pull
export GCS_BUCKET=ray-minutes-app-recordings
./deploy.sh ray-minutes-app europe-west1
```

Then remove public access again, as in [Locking it down](#locking-it-down).

Cloud Run keeps every revision:

```bash
gcloud run revisions list --service minutes --region europe-west1

gcloud run services update-traffic minutes --region europe-west1 \
  --to-revisions minutes-00007-abc=100
```

Rolling back also restores that revision's env vars and its default models. A
revision from before the per-stage models defaults to `gemini-3.6-flash`, which
shuts down on 28 January 2027 and has been blocked for new and inactive Vertex
projects since 19 November 2026. A revision from before the spending limits runs
with no limits at all: its code ignores the `SPEND_LIMIT_*` variables. A
revision from before Use a recording has no `ffmpeg` and cannot process
uploaded recordings.

## Deploying the spending-limits and Use a recording version

Do all of this with no meeting in progress.

This version also adds [Use a recording](README.md#using-a-recording). For
that, the image now installs `ffmpeg` and runs the server as the `node` user
([Uploaded recordings on Cloud Run](#uploaded-recordings-on-cloud-run)), and
there are new variables (`UPLOAD_*`, `FFMPEG_*`, `TRANSCRIBE_PIECE_SECONDS`).
Their defaults are the intended values, so there is nothing to set for them.

Set these eight variables **in the same step as the deploy, never before it**.
Setting them first, with `gcloud run services update`, starts a new revision of
the old code with the new models. The old code sends a thinking setting
(`thinkingBudget`) that the new models reject, and the calls that send it fail
until the deploy.

| Variable | Value |
| --- | --- |
| `MODEL_LIVE` | `gemini-3.5-flash-lite` |
| `MODEL_DIGEST` | `gemini-3.5-flash-lite` |
| `MODEL_TRANSCRIBE` | `gemini-3.5-flash-lite` |
| `MODEL_IDENTIFY` | `gemini-3.8-flash` |
| `MODEL_MINUTES` | `gemini-3.8-flash` |
| `SPEND_LIMIT_MEETING_USD` | `3.90` |
| `SPEND_LIMIT_DAY_USD` | `5.00` |
| `SPEND_LIMIT_MONTH_USD` | `13.00` |

**1. Check the bucket.** The recordings bucket now lives in `europe-west1`; it
was moved from `asia-east2`. `GCS_BUCKET` on the service must name the
`europe-west1` bucket, because the spending record is kept there too.

```bash
gcloud run services describe minutes --region europe-west1 \
  --format='value(spec.template.spec.containers[0].env)' | tr ';' '\n' \
  | grep -E 'GCS_BUCKET|MODEL_|SPEND_LIMIT_|GOOGLE_CLOUD_LOCATION'

gcloud storage buckets describe gs://ray-minutes-app-recordings --format='value(location)'
```

The second command must print `EUROPE-WEST1`.

**2. Deploy, with the values in the same step.** Only `./deploy.sh` wipes env
vars. The GitHub Actions deploy and a plain `gcloud run deploy` keep the ones
the service already has, including any old `MODEL_*`.

- **Plain `gcloud run deploy`** — from Cloud Shell, in the `minutes` folder, on
  the code being deployed:

  ```bash
  gcloud run deploy minutes --source . --region europe-west1 \
    --update-env-vars MODEL_LIVE=gemini-3.5-flash-lite,MODEL_DIGEST=gemini-3.5-flash-lite,MODEL_TRANSCRIBE=gemini-3.5-flash-lite,MODEL_IDENTIFY=gemini-3.8-flash,MODEL_MINUTES=gemini-3.8-flash,SPEND_LIMIT_MEETING_USD=3.90,SPEND_LIMIT_DAY_USD=5.00,SPEND_LIMIT_MONTH_USD=13.00
  ```

- **GitHub Actions** (a push to `main`) passes no env vars, so it cannot set
  these. Either deploy this version by hand with the command above, after which
  the Actions deploy keeps them, or set them with
  `gcloud run services update minutes --region europe-west1 --update-env-vars ...`
  straight after the Actions deploy has finished — never before it starts.
- **`./deploy.sh`** replaces every env var and does not pass `MODEL_*` or
  `SPEND_LIMIT_*`, so it removes them and the defaults in the code apply. Those
  defaults are exactly the values above. Export `GCS_BUCKET` (the `europe-west1`
  bucket) and `RETAIN_AUDIO_DAYS` first, or they are removed as well. Afterwards,
  remove public access again ([Locking it down](#locking-it-down)).

**3. Check it.**

```bash
URL=$(gcloud run services describe minutes --region europe-west1 --format='value(status.url)')
TOKEN=$(gcloud auth print-identity-token)
curl -s -H "Authorization: Bearer $TOKEN" $URL/api/health   # models as in the table
curl -s -H "Authorization: Bearer $TOKEN" $URL/api/usage    # limitUsd 13, day.limitUsd 5
```

`/api/usage` answering `503` means the service cannot read the spending record
in the bucket, and every AI call will be refused until it can. Check that the
service account has `roles/storage.objectAdmin` on the `europe-west1` bucket.

**4. Check that a recording converts.** Through the proxy
([3.2](#32-run-a-two-minute-test-meeting)), start a meeting with **Use a
recording** and upload a short file. Converting is free. If the confirm screen
appears with the recording's length, `ffmpeg` is in the image. "ffmpeg is not
installed on the server" means the service is running an image built from an
older `Dockerfile`. The confirm screen has no delete button. To remove the test
meeting without processing it, find its `id` in the list and delete it, with
`URL` and `TOKEN` from step 3:

```bash
curl -s -H "Authorization: Bearer $TOKEN" $URL/api/meetings
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" $URL/api/meetings/<id>   # {"ok":true}
```

That removes it here and in the bucket, and leaves a `deleted/<id>` marker
there ([Deleting a meeting](README.md#deleting-a-meeting)).

## Upgrading to a model per stage

For a service deployed while `gemini-3.6-flash` was the default. If you are
deploying the spending-limits version, the steps above already cover this: they
set all five `MODEL_*` explicitly. Otherwise start with step 1 below before
deploying, and do all of it with no meeting in progress.

**1. See what the service has set, before deploying.** Any `MODEL_*` variable on
Cloud Run overrides the new defaults.

```bash
gcloud run services describe minutes --region europe-west1 \
  --format='value(spec.template.spec.containers[0].env)' | tr ';' '\n' \
  | grep -E 'MODEL_|GOOGLE_CLOUD_LOCATION'
```

| What you see | What to do |
| --- | --- |
| No `MODEL_*`, location `global` | Deploy. The new defaults apply. |
| `MODEL_*` set, location `global` | Deploy, then step 2. |
| Location pinned to a region, or older models you mean to keep | Step 3, **before** deploying. |

`./deploy.sh` clears every `MODEL_*` and sets the location from
`VERTEX_LOCATION` (`global` if unset). The GitHub Actions deploy keeps whatever
the service already has.

**2. Remove the old overrides** after deploying, unless `./deploy.sh` already
did. Leaving `MODEL_*` on `gemini-3.6-flash` keeps using the retiring model.

```bash
gcloud run services update minutes --region europe-west1 \
  --remove-env-vars MODEL_LIVE,MODEL_DIGEST,MODEL_TRANSCRIBE,MODEL_IDENTIFY,MODEL_MINUTES
```

**3. A service that stays pinned must set `MODEL_IDENTIFY` too.** Speaker names
used to run on `MODEL_TRANSCRIBE` and now have their own variable, which
defaults to `gemini-3.8-flash`. If that is not served where the service is
pinned, the meeting fails after the transcription has been paid for. Set it to
the model `MODEL_TRANSCRIBE` already has:

```bash
gcloud run services update minutes --region europe-west1 \
  --update-env-vars MODEL_IDENTIFY=THE_MODEL_IN_MODEL_TRANSCRIBE
```

All five variables must name a Gemini 3 or later model served at that location.
If you deploy with `./deploy.sh`, it removes all of them, so pass
`VERTEX_LOCATION` and set all five again straight afterwards, before recording
anything. To stop pinning a single region, use the
[EU multi-region](#23-two-locations-not-one).

**4. Check it.** The `/api/health` call in
[3.1](#31-confirm-the-config-landed) lists the model for each stage. An old `.env` overrides the defaults for
`npm run check` and `npm run dev` in the same way, so update that as well.

---

# Watching the cost

Expect **about US$0.46 of Vertex per two-hour meeting** from 1 January 2027, and
about $0.40 until 31 December 2026. `MODEL_TRANSCRIBE=gemini-3.8-flash` takes the
January figure to about $0.88. These are estimates. They allow less transcript
than the one measurement so far, a person speaking without a break: at that
rate a two-hour meeting is about $0.62, or $1.35 with
`MODEL_TRANSCRIBE=gemini-3.8-flash`. That three-minute test meeting cost
$0.031, and Google's token counts matched the app's record of it. The estimates
leave out thinking tokens and the Chinese half of bilingual minutes. The app
records the real cost per meeting — see [Cost in the README](README.md#cost)
for the breakdown and prices. An uploaded recording costs about the same as a
meeting of its length, and the confirm screen shows the most it can cost.
Cloud Run scales to zero, so it costs nothing while idle. Storage is about half
a cent per retained meeting per month.

**In the app.** Each meeting shows "AI cost: about $X (estimated)", with the cost
by stage behind it. The home screen shows this month's and today's totals
against the limits, and `GET /api/usage` returns the same figures. These count
Gemini calls only, at list price: not Cloud Run, storage or tax.

**Spending limits.** The app refuses AI calls past `SPEND_LIMIT_MEETING_USD`
(default $3.90), `SPEND_LIMIT_DAY_USD` ($5.00 per UTC day) and
`SPEND_LIMIT_MONTH_USD` ($13.00 per UTC month). Recording carries on at a limit;
live text pauses, and transcription and minutes stop with a message until Try
again. Change one with:

```bash
gcloud run services update minutes --region europe-west1 \
  --update-env-vars SPEND_LIMIT_MONTH_USD=20
```

The record they are checked against is `gs://<bucket>/usage/YYYY-MM.json`, one
document per UTC month. Deleting meetings does not reduce it. A reservation left
by an instance that died mid-call stays counted as spent for the rest of that
month. Full details: [Spending limits in the README](README.md#spending-limits).

[console.cloud.google.com/billing](https://console.cloud.google.com/billing) →
Reports → filter by project.

**Set a budget alert.** Two minutes, and it's the difference between noticing a
runaway loop today or next month: Billing → Budgets & alerts → Create budget →
scope to this project → alert at 50%, 90%, 100%.

---

# Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| Project missing from `gcloud projects list` | The list index lags | `gcloud projects describe <id>` — if ACTIVE, carry on |
| Project or service invisible in the console | The project has no organization, and the picker filters by org | Set the picker scope to **No organization**, or use `console.cloud.google.com/run?project=<id>` |
| Console shows nothing, gcloud shows everything | Browser signed into a different Google account than gcloud | Compare `gcloud config get account` with the console's avatar |
| "lacks an 'environment' tag" | Advisory org nudge | Ignore |
| `PERMISSION_DENIED` on any Vertex call | Billing not linked, or API off | `gcloud billing projects describe <id>` must say `billingEnabled: true` |
| "Could not load the default credentials" | ADC missing | `gcloud auth application-default login` |
| "Publisher Model … not found" | Model not served at that location, or a `MODEL_*` id that is wrong or retired | `GOOGLE_CLOUD_LOCATION=global` (default) and no old `MODEL_*` on the service — see [2.3](#23-two-locations-not-one) and [Upgrading](#upgrading-to-a-model-per-stage) |
| Meeting fails after the transcript, at the speaker names | `MODEL_IDENTIFY` is not served at that location | Set it to a model that is, or use `GOOGLE_CLOUD_LOCATION=global` — see [Upgrading](#upgrading-to-a-model-per-stage) |
| `Invalid region "global"` from gcloud | Passing the Vertex location where a Cloud Run region belongs | They are separate — `deploy.sh <project> <cloud-run-region>` |
| Build fails immediately | Cloud Build or Artifact Registry API off | `gcloud services enable cloudbuild.googleapis.com artifactregistry.googleapis.com` |
| `git clone` asks for a password and rejects it | GitHub wants a token, not a password | `gh auth login`, or use a PAT |
| Cloned repo looks empty | You are on `main`, which is an empty commit | `git checkout develop` |
| Microphone button does nothing on the phone | Not a secure context | Use the `https://…run.app` URL, never an IP |
| iPhone stops recording partway | Screen locked | Auto-Lock → Never; don't switch apps |
| "ffmpeg is not installed on the server, so recordings cannot be converted." | The image predates Use a recording, or, locally, `ffmpeg` is not installed | Redeploy from the current code. Locally: `sudo apt install ffmpeg`, or set `FFMPEG_PATH` and `FFPROBE_PATH` |
| "The server does not have enough free space…" | An upload piece or a conversion would leave less than `UPLOAD_MIN_FREE_BYTES` free | Wait for other work to finish, delete abandoned uploads (the sweep clears them after `UPLOAD_ABANDON_HOURS`), or raise `--memory`. See [Uploaded recordings on Cloud Run](#uploaded-recordings-on-cloud-run) |
| "Another recording is being converted on the server just now." | One conversion runs at a time | Try again in a minute |
| "The server restarted before the recording was ready…" | The instance was replaced while the upload was converting, or before it was confirmed without a copy in the bucket | Choose the same file again |
| "This recording is … long, longer than 4 h, the most the app takes." | Over `UPLOAD_MAX_SECONDS` | Split the recording, or raise `UPLOAD_MAX_SECONDS` (and memory) |
| "This file is not a recording the app can use." | A format `ffprobe` does not accept here, or not a recording | Convert it to m4a, mp3 or wav first |
| Status pill flicks to "Reconnecting" near 60 min | Cloud Run caps a request at 60 min; a WebSocket is one request | Expected. Audio buffers across it, nothing is lost |
| Meeting stuck on "Transcribing" | Instance reclaimed while the phone was locked | Reopen the meeting. Once its heartbeat is older than `RUN_STALE_SECONDS` (5 minutes) it restarts once and reads the recording back from the bucket |
| "Processing was interrupted more than once" | The run was cut off again after its one automatic resume | Press **Try again**. It carries on from the saved work |
| "The AI spending limit for … has been reached" | A spending limit refused the next call | Wait for the next UTC day or month, or raise the variable the message names; then **Try again** |
| "Live text has paused. Recording continues." | Live text used its half of the meeting limit, or another limit was reached | Nothing to do during the meeting: the recording is unaffected. After Stop, the transcript and minutes are made if the meeting, day and month limits leave room |
| "The record of AI spending could not be read or saved" | The service cannot read or write `usage/` in the bucket, or the document there is damaged | Check the service account's access to the bucket; look at the file with `gcloud storage cat gs://<bucket>/usage/YYYY-MM.json` |
| "This meeting is already being processed", or "… being processed by another copy of the server" | A run is going on this instance, or on another one whose heartbeat is recent (for example during a deploy) | Wait for it to finish |
| "2 meetings are already being processed on this server" | Two runs are going and a third was started | Wait for one to finish, then start it again |
| `403 Forbidden` opening the URL | The service is private | Expected until the app has a login — see [Locking it down](#locking-it-down) |
| "… is longer than N characters" or "… has more than N entries" | A field on the setup screen is over its cap | Shorten it. Caps: [README](README.md#when-processing-is-interrupted) |
| Past meetings vanished | No `GCS_BUCKET`, instance recycled | Set a bucket and redeploy. Nothing recovers what is already gone |
| Minutes name people "Speaker 2" | Nobody was identified | Check the roll call happened; fill in the attendee list next time |
| Cantonese comes out as 是/不是/的 | Model drifted to 書面語 | Confirm with `npm run check -- recording.m4a`, then strengthen rule 1 in `server/src/prompts.ts` or try another `MODEL_TRANSCRIBE` |

Logs:

```bash
gcloud run services logs read minutes --region europe-west1 --limit 100
```

---

# Tearing it down

```bash
gcloud run services delete minutes --region europe-west1

# Deletes every recording, transcript and set of minutes, the spending
# record under usage/ and the deleted/ markers. Irreversible.
gcloud storage rm -r gs://ray-minutes-app-recordings

gcloud iam service-accounts delete \
  minutes-run@ray-minutes-app.iam.gserviceaccount.com
```

Or delete the project, which stops all billing:

```bash
gcloud projects delete ray-minutes-app
```
