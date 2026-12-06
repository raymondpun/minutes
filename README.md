# Minutes

Put a phone on the table, press start, chair your meeting. When you press stop
you get formal minutes in English — resolutions, motions, votes, action items —
drafted from the recording, with the original Cantonese quoted underneath every
claim so you can check the translation was fair.

Built for **in-person** meetings conducted in **Cantonese mixed with English**.
Runs entirely in your own Google Cloud project.

No meeting to record? Choose **Use a recording** instead and upload a file
made elsewhere. It goes through the same steps. See
[Using a recording](#using-a-recording).

---

## What you actually do

**Press start. Press stop.** Everything between is automatic.

```
  you                        the app
  ───                        ───────
  press Start        ──►     records; prompts the room to introduce themselves
                             detects when the introductions finish, moves on
                             transcribes in the background
                             posts a summary block every ~5 min
  (glance at the                 you can scroll back through it any time
   summary if you                 or search the raw transcript
   want to)                   you can Pause and Resume for a break

  press Stop         ──►     transcribes the whole recording with speakers
                             maps the voices to the names from the roll call
                             drafts the formal minutes
                             ── only stops to ask if a voice went unidentified

  read the minutes
```

The only interruption that survives is the one that earns its place: if a voice
was never named, or a name was inferred rather than heard, it stops and asks.
When everyone introduced themselves properly it goes straight through. An
uploaded recording always stops to ask, because nobody did a roll call (see
[Checking who was speaking](#checking-who-was-speaking)).

## How it works

```
phone mic
   │  16 kHz mono PCM, streamed over a websocket
   ▼
server ──► 20s chunks (60s after the mic check) ──► Gemini ──► live transcript
   │                                                              │
   │                                                              ▼
   │                                        every ~5 min ──► summary block
   │  full recording accumulating on disk
   ▼
on Stop ──► Gemini ──► verbatim diarized transcript, Cantonese in 口語
              │
              ├──► voices matched to names using the roll call
              │      └──► asks you only if something is uncertain
              │           (an uploaded recording: always)
              │
              └──► Gemini ──► formal English minutes, every claim timestamped
                                └──► audio retained 30 days for playback
```

## How the app knows who is speaking

This is the part that surprises people, so it is worth being precise.

**It does not happen live.** The 20s and 60s chunks are transcribed
independently and carry no speaker identity — a chunk at 01:00:00 has no idea
what a chunk at 00:00:30 heard. Chunked audio fundamentally cannot do this.

**It happens once, at the end, over the whole recording in as few requests as
possible.** With a bucket, a recording of up to an hour
(`TRANSCRIBE_PIECE_SECONDS`) goes in a single request. That is the entire
reason the authoritative transcript is built from the complete file rather
than assembled from the live fragments. In that one request the model hears
the roll call at 00:00:30 *and* the voice at 00:50:00, and can tell they are
the same person. Two steps:

1. **Diarization — acoustic.** The model separates the voices and labels them
   `Speaker 1`, `Speaker 2`, `Speaker 3`, consistently from the first minute to
   the last. This is voice similarity. It knows nothing about names.
2. **Name mapping — textual.** A second, text-only pass reads that transcript,
   finds `Speaker 2: 我係 Cheryl，負責 finance` at 00:00:30, and maps Speaker 2
   to Cheryl everywhere — including at 01:00:00. It also picks up names from how
   people address each other (`Raymond 你點睇?` followed by an answer).

**There is no magic phrase.** Anything that reads as a self-introduction works:
`我係 Raymond` · `Hi, I'm Cheryl` · `Peter here, operations` · `我叫陳大文`.
Marking where the roll call ended just tells step 2 where to look hardest.

**The one thing that weakens it: seams.** Without a `GCS_BUCKET`, a recording
longer than about 5½ minutes is transcribed in segments of that length,
because each one is sent inline and a request has a size limit. With a bucket,
a recording longer than an hour is transcribed in pieces of at most an hour,
because one reply holds at most 65,536 tokens of transcript (see
[Long meetings](#long-meetings)). Either way, each piece is told which speaker
labels the pieces before it used, and speaker labels can still drift a little
across the seams. Fewer seams is better, so for meetings over about 40
minutes, configure the bucket.

Worth noting that a dedicated speech engine cannot rescue this either. Chirp 3
on Vertex supports streaming, and supports diarization, but
[not at the same time](https://docs.cloud.google.com/speech-to-text/docs/models/chirp-3)
— diarization is `BatchRecognize`/`Recognize` only. There is no configuration of
any of this that gives you live speaker labels.

### Checking who was speaking

After name mapping the pipeline may stop at **Who was speaking?** before it
drafts anything.

- **A microphone meeting stops only when something is uncertain**: a voice with
  no name, or a name with low confidence. Otherwise it drafts straight away.
- **An uploaded recording always stops**, with "Check who was speaking" when
  every name looks confident. It had no roll call, so a confident name rests on
  someone being addressed rather than introducing themselves, and nobody was in
  the app to watch the voices being labelled. A video played in the room, or
  one voice split in two, is only caught by someone listening.

Each voice the transcript separated gets a card with:

- **What it said.** Its talk time, its number of contributions, and up to four
  of its sentences, each with a play button. The server prefers sentences of 2
  to 20 seconds that nobody else talks over, spread across the meeting. When
  there are not four, it adds clean sentences of other lengths, then
  talked-over ones. Only one clip plays at a time. Once the recording is
  deleted the sentences are still shown, without play buttons.
- **The AI's guess.** The name and role it found, a confidence badge (or "not
  identified"), and the words it based the guess on, with a play button at the
  moment they were said.
- **A name box.** The expected attendees from the setup screen appear as
  buttons; tap one to fill the box. A name already given to another voice is
  dimmed but can still be tapped.
- **Same person as…** for one person the transcript heard as two voices. The
  card collapses to "Same person as Speaker 1 · Undo"; its sentences still
  play, and the card it joined shows the combined talk time. Undo brings back
  any name typed on the card before the merge.
- **Not a participant** for a voice that is not a member of the meeting: a
  video, a waiter, a passer-by. The card dims, and the name box asks "What was
  it? (optional)".

**What these do to the minutes.**

- **A merged voice becomes one person.** Every line it said is written under
  the name of the voice it joined (or that voice's label, if it has no name),
  and only that voice is in the list of speakers the minutes are drafted from,
  credited with both voices' contributions. A name typed on the merged card is
  dropped.
- **A voice that is not a participant stays in the transcript**, under its
  description or its label, and the minutes model is told what it is: never
  present or in attendance, never the proposer, seconder or voter on anything,
  never given a decision or an action, and mentioned only where it matters ("A
  video was shown in which…"). It raises no "never identified" flag. If the
  model lists its description as present or in attendance anyway, the server
  takes it out, unless a participant has exactly the same name.
- **At least one voice must stay a participant.** Otherwise **Draft the
  minutes** is disabled, and the server refuses the save with "At least one
  speaker must be a participant."
- The warning about unnamed speakers counts only participants that are not
  merged.

**Names and roles stay on one line.** Line breaks, tabs, control characters and
runs of spaces collapse to one space, in names typed here and in names the
model returns, before the 200-character limit is checked. Each name is written
into a line of the minutes prompt, and a line break there could read as a new
instruction.

**Still no voiceprints.** The sentences and talk times are worked out from the
transcript's text and times each time the screen loads, and played from this
meeting's own recording. Nothing about a voice is stored or compared with
another meeting. A merge is a person's decision about two labels in one
meeting.

**What is saved.** The decisions go into `speakers.json` with the names. Two
optional fields, written only when set:

```json
[
  { "speakerId": "Speaker 1", "name": "Chan Tai Man", "role": "Chair",
    "confidence": "high", "evidence": "我係 Chan Tai Man，今日做主席",
    "evidenceTime": 12.4, "segmentCount": 41 },
  { "speakerId": "Speaker 3", "name": null, "role": null, "confidence": "low",
    "evidence": null, "evidenceTime": null, "segmentCount": 6,
    "sameAs": "Speaker 1" },
  { "speakerId": "Speaker 4", "name": "Video clip", "role": null,
    "confidence": "high", "evidence": null, "evidenceTime": null,
    "segmentCount": 3, "notParticipant": true }
]
```

- `sameAs` names the voice this one was merged into. Saving flattens chains
  (Speaker 3 → Speaker 2 → Speaker 1 saves Speaker 3 → Speaker 1), so it always
  names a voice that is not itself merged. A merged entry has no name and is
  never `notParticipant`.
- `notParticipant: true` marks a voice that is not a member of the meeting. Its
  `name`, if any, is a description.
- A file without either field, such as every meeting confirmed before they
  existed, drafts exactly as it did. A `sameAs` in a hand-edited file that names
  no voice in the list, names itself, or goes round in a circle counts as not
  merged.

**In the API.** While a meeting waits at this screen, `GET /api/meetings/<id>`
adds `speakerSamples`: one entry per label, `{ speakerId, talkSeconds, clips }`,
each clip `{ start, end, text }`. It is `null` at any other status and `[]` for
a damaged transcript. Nothing is stored, so a meeting that was already waiting
gets samples without being processed again. Each clip plays through
`/clip?at=<start>` (see [How the audio is referenced](#how-the-audio-is-referenced));
the web app rounds `at` *up* to the tenth of a second, because the previous
speaker's sentence often ends exactly where this one starts, and rounding down
would play the previous speaker.

`PUT /api/meetings/<id>/speakers` takes
`{ speakers: [{ speakerId, name, role, sameAs, notParticipant }] }`. `sameAs`
empty or null means not merged. It answers 400 for a name or role over 200
characters, a `sameAs` that is not another speaker of the meeting, a speaker
merged with itself, merges in a circle, or no participant left.

## Why Gemini rather than a speech engine

Dedicated engines are trained one language at a time and mangle code-switching. `我哋個 budget 已經
approve 咗` is one sentence to a multimodal model and two broken ones to an ASR
pipeline.

## What it will and will not do

**Will**

- Record a long in-person meeting from a phone on the table
- Take a recording made elsewhere (a voice memo, a video call's download) and
  process it the same way
- Transcribe Cantonese/English code-switching, keeping Cantonese in 口語
  (`係 唔係 嘅 咗`) and English in Latin script
- Separate speakers and name them from the introductions at the start
- Let you listen to each voice before drafting, merge one person heard as two
  voices, and mark a voice that is not in the meeting (a video, a waiter)
- Draft formal minutes: `RESOLVED THAT…`, motions with proposer/seconder/votes,
  actions with owner and due date
- Anchor every resolution and action to a timestamp and a verbatim quote
- Flag what it could not establish, instead of smoothing it into confident prose
- Let you play back the audio behind any quote or transcript line
- Export to Word (.docx), Markdown, JSON or plain text
- Pause and resume, releasing the mic so the room can see it has stopped

**Will not**

- Recognise a voice from a previous meeting. That needs stored voiceprints,
  which is biometric data with its own legal weight class. Deliberately absent.
- Name someone who never introduced themselves and is never addressed by name.
  They appear as "an unidentified attendee" and get flagged.
- Attribute speakers in the live transcript. That only becomes possible once the
  whole recording can be heard at once — see above.
- Produce a signed record. It produces a draft that a human approves.

## Setup

You need a GCP project with billing, and `gcloud`. **There are no API keys.**
Vertex authenticates with Application Default Credentials — one `gcloud`
command locally, and the attached service account on Cloud Run. Nothing to
create, paste, rotate or leak; the only thing you must set in `.env` is the
project id.

```bash
git clone <this repo> && cd minutes
npm install
cp .env.example .env      # set GOOGLE_CLOUD_PROJECT
gcloud auth application-default login
gcloud services enable aiplatform.googleapis.com
sudo apt install ffmpeg   # for Use a recording; brew install ffmpeg on a Mac

npm run check             # confirm it can actually reach Vertex
npm run dev               # server :8080, web :5173
```

`http://localhost:5173` works on your laptop for testing.

### Running locally

**Where `.env` is read from.** `npm run dev` and `npm run check` read two
files: `.env` in the repo root, and `server/.env`. Neither is required. When
the same variable is set in more than one place, the order is:

1. the real environment (`GOOGLE_CLOUD_PROJECT=x npm run dev`, or an `export`
   in your shell) wins;
2. then the root `.env`;
3. then `server/.env`.

So a variable exported in your shell overrides the file, which is easy to
forget: an exported `GCS_BUCKET` beats the one in `.env`. `npm test` reads
neither file, so a real project id, bucket or limit never reaches a test.

**ffmpeg** is needed only for [Use a recording](#using-a-recording). The server
calls `ffmpeg` and `ffprobe` from the `PATH`; set `FFMPEG_PATH` and
`FFPROBE_PATH` to use other copies. Without them, recording from the
microphone works, and an uploaded file is refused with "ffmpeg is not installed
on the server, so recordings cannot be converted." On Linux the server also
caps their memory with `prlimit`, which is part of `util-linux` and normally
already installed. Without it they run uncapped and the server log says so.
The Docker image has both.

**Old uploads in your local data folder are cleared.** The server runs the
[abandoned-upload sweep](#abandoned-uploads-are-cleared) every time it starts,
`npm run dev` included, and then every hour. In a `DATA_DIR` you keep between
runs, an upload left unfinished for 24 hours goes back to "choose the file
again" and loses the part already sent. With `GCS_BUCKET` in `.env`, a
converted recording nobody confirmed can also lose its local `audio.pcm`, and
**Process recording** fetches it from the bucket instead. To keep them, put
`UPLOAD_ABANDON_HOURS=0` in `.env`.

**The dev server listens on all interfaces.** Both Vite (`:5173`) and the API
server (`:8080`) accept connections from any machine that can reach yours, on
your network or through a tunnel. The app has no login, so anyone who reaches
them can start meetings and spend from your AI budget.

### Check it works before you need it

```bash
npm run check
```

A few tiny calls — a fraction of a cent — verifying credentials, that every
distinct configured model (and thinking level) is served at your Vertex location
with structured output honoured, that the models which hear audio accept it
inline, and that the bucket is readable and writable. Every failure prints the
likely fix. Its calls count towards the daily and monthly
[spending limits](#spending-limits), and a call a limit refuses is not sent.

The more valuable mode takes a real recording:

```bash
npm run check -- ~/Downloads/test.m4a
```

Record two minutes on your phone with a colleague, both saying your names, and
run it through. It prints the transcript with speakers, the name mapping and
the evidence behind it, drafts the minutes to `server/preflight-minutes.md`, and
checks the one failure that hides best: whether the model is quietly rewriting
spoken Cantonese (係 唔係 嘅 咗) into formal 書面語 (是 不是 的 了), which would
destroy the transcript's value as evidence.

Do this before a meeting that matters.

### Getting it onto a phone

Browsers refuse microphone access outside a secure context, so a phone
**cannot** use `http://192.168.x.x:5173`. It needs HTTPS. Two options.

**Deploy it:**

```bash
./deploy.sh YOUR_PROJECT_ID europe-west1     # Cloud Run, real HTTPS, ~5 min
```

**→ [DEPLOY.md](DEPLOY.md) is the full step-by-step, and it needs nothing
installed locally.** The whole deployment runs in Cloud Shell — a terminal in
your browser that already has gcloud and git. The container is built by Cloud
Build from the Dockerfile, so there is no `npm install` anywhere in it. Covers
project setup, billing, the bucket, where configuration actually lives (on the
Cloud Run service, not in a file), why there are no API keys, locking the URL
down, rolling back, cost, and a troubleshooting table.

**Or, to test against your laptop, use a private tunnel.** A private tunnel
gives the dev server an HTTPS address that only your own devices can open.
Tailscale Serve is one: with Tailscale on the laptop and the phone, serve
port 5173 to your tailnet, for example `tailscale serve --bg 5173`. Vite then
refuses requests for that host name until you allow it, so start the dev
server with the host name the tunnel gives you in place of `<host>`:

```bash
__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS=<host> npm run dev
```

It has to be in the shell, not in `.env`: Vite reads it from its own
environment, and the `.env` files are read by the API server only. Vite passes
`/api` and the audio websocket on to the server on `:8080`, so one tunnel to
5173 is enough.

**Do not use a public tunnel** (cloudflared quick tunnels, ngrok, Tailscale
Funnel) while the app has no login. Anyone with the address can start meetings
and use up the AI budget, and hear the recordings.

Then open the HTTPS URL on the phone and add it to the home screen — iOS
`Share → Add to Home Screen`, Android `menu → Install app`. Running from the
home screen keeps Safari's chrome from stealing taps mid-meeting.

**Until the app has a login, the deployed service is kept private** (see
[Privacy](#privacy)), and a phone's browser gets `403 Forbidden` from it. To
use the deployed service from a laptop in the meantime,
`gcloud run services proxy minutes --region europe-west1` serves it at
`http://localhost:8080` with your own Google credentials; `localhost` counts as
a secure context, so the microphone works there. Whether the proxy carries the
audio websocket has not been tested here.

### Long meetings

Optional, and worth it above about 40 minutes:

```bash
gcloud storage buckets create gs://your-minutes-audio --location=europe-west1
echo "GCS_BUCKET=your-minutes-audio" >> .env
```

Without a bucket, recordings over about 5½ minutes are transcribed in
overlapping segments and stitched. That works, but speaker labels drift a
little across seams.

With a bucket, the recording is uploaded to it and Gemini reads it from there.
Up to `TRANSCRIBE_PIECE_SECONDS` (default 3600, one hour) it goes in one
request, and the labels stay stable start to finish.

**Longer than that, it goes in pieces.** The transcript of one request comes
back as one reply of at most 65,536 tokens. A 164-second test recording of one
person speaking Cantonese without a break produced 2,073 tokens of transcript,
about 12.6 a second, so continuous speech fills a reply in about an hour and a
half. So a longer recording is cut into pieces of at most an hour, spread
evenly and overlapping by 10 seconds, and each piece is told which speaker
labels the ones before it used. A 90-minute meeting is two pieces of about 45
minutes. The overlaps count towards the hour, so a meeting of exactly two hours
is three pieces of about 40 minutes.

- **Each piece is its own object** in the bucket,
  `meetings/<id>/pieces/NN.audio.wav`, streamed from a byte range of the
  recording on disk, or of the archived `audio.wav` after a cold start, so the
  whole recording is never held in memory. They are deleted once the
  transcript is saved, and with the recording. Any that a failed run leaves
  behind end in `audio.wav`, so the bucket's lifecycle rule for recordings
  removes them too (see [Retention](#retention)).
- **Each finished piece is saved** as `transcript-pieces/NN.json`, in the
  meeting folder and in the bucket, before the next one starts. A run that is
  resumed or tried again uses those and pays only for the pieces not yet done.
  They are deleted once the whole transcript is saved, and before a re-process
  from scratch. The segments of a recording without a bucket are saved the
  same way, in the meeting folder.

`TRANSCRIBE_PIECE_SECONDS` can be lowered for faster speakers. It is at least
60.

## Using a recording

**Use a recording** takes an audio file instead of the microphone, and makes
minutes from it in the same way. It is for two things:

- **Testing without a live meeting.** Record a few minutes on your phone once,
  then put the same file through the app as often as you like.
- **A recording made elsewhere.** A phone's voice memo, a video call's
  download, a dictaphone.

### What you see

1. **Choose the file.** New meeting → **Use a recording**. Fill in the meeting
   details as for a live meeting: only the title is required, and the
   attendee list helps the names. The roll call parts are not shown. Choose
   the file, then **Upload recording**.
2. **Upload.** The file goes to the server in 8 MiB pieces, with a progress
   bar in MB and per cent. A piece that fails is tried again up to three
   times. If the upload stops (the connection drops, the phone locks, you
   press **Stop and finish later**), open the meeting from the list and choose
   the same file again. It carries on from where the server got to, as long
   as the file is the same size and you come back within
   `UPLOAD_ABANDON_HOURS` (see
   [Abandoned uploads are cleared](#abandoned-uploads-are-cleared)).
3. **Converting (free).** The server checks the file with `ffprobe`, then
   converts it with `ffmpeg` into the audio the microphone sends: 16 kHz mono.
   No AI call is made, and nothing is spent. Once the conversion is complete
   the uploaded file is deleted from the server. It never goes to the bucket.
4. **Confirm.** The screen shows the recording's real length, measured on the
   converted audio, and "AI cost: at most $X (estimated)". If a spending limit
   leaves no room, it names that limit instead. **Process recording** stays
   disabled until you tick "Everyone in this recording agreed to it being
   recorded and turned into minutes." The server refuses to start without
   that confirmation, and records when it was given.
5. **Reading through.** The converted audio goes through the live steps of a
   meeting, so the live text and the summary blocks appear on screen as they
   would during the meeting. There is no roll call: nobody marked where the
   introductions ended. It runs as fast as the model answers, each chunk
   waiting for the one before, and shows "Reading through the recording: 34 of
   120 min".
6. **Transcript, names, minutes.** Then what happens after Stop. The names
   come from introductions and from how people address each other, wherever
   they are in the recording. One difference: it always stops at **Who was
   speaking?** so you can listen to each voice and check the names, even when
   every name looks confident (see
   [Checking who was speaking](#checking-who-was-speaking)).

You can leave the screen at any point after the upload and come back to it.
The home screen marks the meeting "Uploaded".

### Formats

The server accepts these containers, as `ffprobe` names them: mp4, m4a, mov
and 3gp; mp3; wav; ogg; webm and mkv; flac; aac. It uses the first audio
stream, so the sound of a video works too. The file picker offers audio files
(M4A, MP3, WAV, AAC, OGG, WebM, FLAC).

Refused, with a reason: any other format, including playlists and lists of
other files; a file with no sound in it; a recording shorter than a second;
one longer than `UPLOAD_MAX_SECONDS`. A recording that turns out to be too long
while it is converted is refused too. It is never cut short, because minutes
of the first four hours would read as if that were the whole meeting.

### Limits

| Variable | Default | What it does |
| --- | --- | --- |
| `UPLOAD_MAX_BYTES` | `500000000` (500 MB) | Largest file accepted, from the size the browser declares before any of it is stored |
| `UPLOAD_MAX_SECONDS` | `14400` (4 hours) | Longest recording, measured on the converted audio. This also bounds what processing it can cost |
| `UPLOAD_MIN_FREE_BYTES` | `500000000` | Free space kept back in `DATA_DIR`. A piece of an upload, or a conversion, that would leave less is refused with "The server does not have enough free space…". On Cloud Run that space is the instance's memory (see [DEPLOY.md](DEPLOY.md#uploaded-recordings-on-cloud-run)) |
| `UPLOAD_ABANDON_HOURS` | `24` | How long an upload may sit untouched before the sweep clears its files (see [Abandoned uploads are cleared](#abandoned-uploads-are-cleared)). `0` turns the sweep off. An unreadable or negative value means `24` |
| `FFMPEG_MEMORY_LIMIT_MB` | `1024` | Memory `ffmpeg` and `ffprobe` may reserve, enforced with `prlimit`. A file built to make a decoder allocate gigabytes is stopped instead of taking the server down. `0` turns it off |
| `FFMPEG_PATH`, `FFPROBE_PATH` | `ffmpeg`, `ffprobe` | The programs the server runs |

One recording is checked or converted at a time on a server. A second
conversion waits, and says "Waiting for another recording to finish
converting". Checking a newly uploaded file waits at most 20 seconds for its
turn; after that the upload screen says "Another recording is being converted
on the server just now. Try again in a minute."

`ffmpeg` must be installed where the server runs. Locally:
`sudo apt install ffmpeg` (or `brew install ffmpeg`). The Docker image
installs it, and `prlimit` with it.

### Spending limits on a recording

The [spending limits](#spending-limits) apply as for any meeting.

- **Uploading, checking and converting are free.** No AI call, and no run
  slot.
- **The at-most cost** on the confirm screen is priced on the converted
  length: live text over the whole recording, in the chunk sizes a live
  meeting uses, plus the summary blocks, the transcript, the names and the
  minutes, with every call retried to its last attempt. The live part is
  capped at live text's half of the meeting limit. The total is capped at
  what the meeting and monthly limits still allow.
- **Process recording takes a run slot.** With two meetings already being
  processed, it is refused with "2 meetings are already being processed on
  this server".
- **A limit during the read-through is not a failure.** Live text stops,
  the rest of the read-through is skipped, and the screen says "Live text
  stopped at the … limit. The transcript and minutes still run." They do, if
  the meeting, daily and monthly limits leave room for them.

### When conversion fails

The meeting shows as failed, with the reason: the file would not decode, the
server is short of free space, or `ffmpeg` is not installed. **Try again**
converts the uploaded file again. It is free: no AI call, no run slot, and it
ends at the confirm screen, never at a paid step. If the uploaded file has
gone (the server restarted), Try again sends you back to choose the same file
again. A failed conversion left for `UPLOAD_ABANDON_HOURS` goes back there by
itself, when the [sweep](#abandoned-uploads-are-cleared) clears the file.
**Re-process the recording from scratch** is refused for a recording nobody
has confirmed.

### If the server restarts

A restart is the server process stopping: a deploy, a crash, or Cloud Run
replacing the instance, which empties its disk. Run locally, the files on disk
survive it.

| Where it had got to | Running locally | On Cloud Run, with a bucket |
| --- | --- | --- |
| Uploading | The part already sent is kept until the [sweep](#abandoned-uploads-are-cleared) clears it. Open the meeting and choose the same file: it carries on | The meeting is only on the instance, so it goes with it. Start a new one |
| Converting | Converted again from the uploaded file once the server finds the run stalled ([at start-up or when the meeting is opened](#when-processing-is-interrupted)) | The uploaded file went with the instance. The meeting goes back to the upload screen with "The server restarted before the recording was ready…": choose the same file again |
| Waiting for you to confirm | Nothing changes | The converted audio was saved to the bucket as `audio.wav` before the confirm screen, and **Process recording** fetches it back. With `RETAIN_AUDIO_DAYS=0` it was not saved there, so you are sent back to choose the file again |
| Reading through | Carries on from transcription. The read-through is not repeated: that would pay for live text twice | The same. The audio is in the bucket by then |
| Transcription and after | As for a recorded meeting: [When processing is interrupted](#when-processing-is-interrupted) | The same |

Without a bucket on Cloud Run nothing survives a restart, uploaded recordings
included. Run it locally instead.

**Why `RETAIN_AUDIO_DAYS=0` changes this.** Saved before you confirm, the
converted audio is an ordinary `audio.wav`, under the bucket's lifecycle rule,
so a recording nobody confirms is deleted after `RETAIN_AUDIO_DAYS` days. With
`0`, `deploy.sh` sets no lifecycle rule, and a recording nobody confirmed would
stay in the bucket. So with `0` it goes to the bucket only once you confirm,
and drafting deletes it, as it does every recording with that setting.

### Abandoned uploads are cleared

A meeting left part-way through its upload holds the part received (up to
`UPLOAD_MAX_BYTES`) in its folder. One left at the confirm screen holds its
converted audio, about 115 MB an hour. On Cloud Run that space is memory.
Walking away, closing the tab or never pressing **Process recording** sends
nothing to the server, so the server finds these files by age instead.

**When.** A sweep runs once when the server starts, after the meeting list is
restored from the bucket, and then every hour. `UPLOAD_ABANDON_HOURS=0` turns
it off.

**Untouched** means the meeting's `meta.json` and the file itself were both
last written more than `UPLOAD_ABANDON_HOURS` (24) hours ago.

**What it clears:**

| Where the upload stopped | What the sweep does |
| --- | --- |
| Uploading (`setup`), or failed while converting | Removes `upload.src`, and any converted audio left from an earlier attempt, here and in the bucket. The meeting goes back to the upload screen with nothing received and "This upload was left unfinished for over 24 hours, so the part received was removed. Choose the same file again to upload it." The number is `UPLOAD_ABANDON_HOURS` |
| Waiting for you to confirm (`uploaded`) | Removes the local `audio.pcm` only when all of these hold: a bucket is configured; its `audio.wav` matches the local file in both size and MD5; and the lifecycle rule will not remove that copy within the next `UPLOAD_ABANDON_HOURS`, judged from its creation time plus `RETAIN_AUDIO_DAYS`. The meeting stays at the confirm screen, and **Process recording** fetches the audio from the bucket. Otherwise the local file is kept: no bucket, `RETAIN_AUDIO_DAYS=0` (nothing is saved to the bucket before you confirm), a copy that differs, or a check that fails |

**What it never touches:** a meeting being recorded, converted, read through
or processed, on this server or, by its heartbeat, on another; an upload with
pieces arriving or a finish under way; a meeting being deleted; and a meeting
recorded from the microphone. With a bucket, it also leaves a meeting alone
when the bucket's copy of its record shows another instance has moved it on.
Each meeting is checked again just before anything is removed.

The meeting itself is never removed. The server log has one `[sweep]` line for
each file removed. A failure on one meeting is logged and the sweep moves on
to the next.

## Getting good results

The model is not the bottleneck. In order of impact:

1. **Microphone placement.** Phone flat in the middle of the table, screen up,
   away from laptop fans and aircon vents. Beyond about two metres, speech
   becomes mush and nothing downstream recovers it. For 8+ people, a ~HK$900 USB
   conference puck will do more for your minutes than any prompt engineering.
2. **Fill in the attendee list** before you start. It turns name identification
   from a guessing problem into a matching problem, and fixes spelling.
3. **Do the roll call.** The app prompts for it and moves on by itself when the
   introductions stop. Anyone who skips it, or arrives late, will not be named —
   though they can still say their name aloud at any point.
4. **Watch the live transcript for the first minute.** If the person at the far
   end never appears, move the phone. This is the entire reason the live pass
   exists.
5. **Give it the agenda.** Minutes get structured around it.

### iPhone

If the screen locks, iOS suspends the audio context and recording stops. The app
takes a wake lock where Safari supports it (16.4+) and warns you loudly where it
does not — but before a long meeting, set **Settings → Display & Brightness →
Auto-Lock → Never**, and do not switch apps.

## Privacy

- Audio goes to Vertex AI in **your** project. Not to a third-party SaaS.
- The recording is kept for `RETAIN_AUDIO_DAYS` — 30 days by default, enforced by
  the bucket — and then deleted. `0` deletes it as soon as the minutes are
  drafted; `forever` never does. Transcript and minutes are always kept. See
  [Retention](#retention). Without a bucket nothing enforces it: the copy on
  the server's disk is kept until you delete it, unless `RETAIN_AUDIO_DAYS` is
  `0`.
- The app makes you confirm you have told the room before it will start. You are
  recording colleagues; under the PDPO they are entitled to know what is being
  collected and why. For an uploaded recording, you confirm that everyone in it
  agreed before anything is spent on it.
- No voiceprints are computed or stored, so nobody is identifiable across
  meetings. The voice samples on the speaker screen are sentences played from
  that meeting's own recording, chosen from the transcript's times; nothing
  about a voice is kept or compared between meetings.

**The service is kept private until the app has a login.** That is the owner's
decision. Every meeting started at the URL spends from the same monthly AI budget
(see [Spending limits](#spending-limits)), so an anonymous visitor could use it up,
and after that no meeting gets a transcript or minutes until the next month.
`./deploy.sh` still passes `--allow-unauthenticated`, so after every run of it,
remove public access again — the command is in
[Locking it down](DEPLOY.md#locking-it-down).

## Where everything is stored

One directory per meeting — a meeting is a folder you can zip, inspect or
delete, which is the right shape for recordings of real people.

```
data/meetings/<meeting-id>/
  meta.json          title, attendees, agenda, status, pause marks
  upload.src         an uploaded file as it arrived, until it is converted.
                     Always this name; the file's own name is for display only
  audio.pcm          raw 16 kHz mono PCM, deleted after drafting once the
                     bucket has a copy, or with RETAIN_AUDIO_DAYS=0;
                     otherwise kept
  live.jsonl         the rough live transcript, one line per chunk
  digest.jsonl       the rolling summary blocks
  transcript-pieces/ NN.json per finished piece of a transcript made in
                     several requests, until the whole transcript is saved
  transcript.json    the verbatim diarized transcript (口語 Cantonese)
  speakers.json      voice → name mapping, with the evidence for each, and
                     any merges and non-participants a person marked (see
                     Checking who was speaking)
  minutes.json       the structured minutes
  minutes.md         the rendered document
  usage.jsonl        one line per AI call: model, token counts, estimated cost.
                     No prompts, transcript text or names
```

The record the spending limits are checked against is **not** in the meeting
folder. It is one file per UTC month, `usage/YYYY-MM.json` — in the bucket when
there is one, otherwise under `DATA_DIR/usage`. Deleting a meeting deletes its
`usage.jsonl` but leaves its cost in that monthly record. See
[Spending limits](#spending-limits).

Locally that is `DATA_DIR`, `./data` relative to the folder the server starts
in: `server/data` under `npm run dev`. On Cloud Run it is the instance's disk,
**which does not survive the instance** — and with scale-to-zero the instance is
reclaimed between meetings. So with a bucket configured, every document above is mirrored
to `gs://<bucket>/meetings/<id>/` when a stage completes, and restored from
there: the meeting index at boot, the rest when a meeting is opened (see
[Cold start](#cold-start)).
That is what makes scale-to-zero safe rather than lossy.

**Without a bucket, run it locally**, or past meetings will disappear.

### Deleting a meeting

The app offers **Delete this meeting** on the upload screen of a recording that
was stopped, refused or needs its file again. Any meeting can be deleted with
`DELETE /api/meetings/<id>`.

A delete removes everything kept for the meeting: its folder here (documents,
`upload.src`, `audio.pcm`, transcript pieces), and with a bucket every object
under `gs://<bucket>/meetings/<id>/` (documents, `audio.wav`, `pieces/` and
`transcript-pieces/`). It also writes a small marker, `deleted/<id>`, in the
bucket. Nothing brings a deleted meeting back: not a restart, not opening its
link, not automatic resume. Restoring from the bucket checks for the marker
first, so another instance that opens the meeting removes its own copy instead,
and a restart removes any of its objects still in the bucket. The meeting list
leaves it out, and its link answers 404.

Work already under way for the meeting stops at its next step. No new AI call
is sent for it, retries included; a call already sent finishes and is paid for.
A stage that stops this way is not recorded as a failure. It cannot recreate
the meeting's folder, and anything it writes to the bucket afterwards is
removed again.

| Answer | When |
| --- | --- |
| `200 { ok: true }` | Deleted. Also for a meeting already deleted, so deleting twice does no harm |
| `404` "Meeting not found" | The meeting exists nowhere: no folder here, nothing in the bucket, no marker. Nothing is written. The upload screen treats this as done |
| `503` "The meeting could not be deleted just now, so it has been kept. Try again in a moment." | The bucket did not take the marker, and confirms it is not there. Nothing was removed |
| `503` "The meeting could not be deleted just now. Try again in a moment." | The bucket could not say whether the meeting exists, or whether the marker landed. Nothing was removed here, but if the marker did land, the next restore from the bucket (a restart, or opening the meeting) removes it. Try again |

If a stage was refused while the failed delete was being tried, the meeting
shows as failed at that stage with "This stopped because the meeting was being
deleted, and the delete did not go through. Try again." **Try again** carries
on.

Without a bucket, the delete removes the folder and nothing more is needed: no
marker is written, and nothing can restore the meeting.

Deleting a meeting does not reduce the [spending record](#where-the-record-lives):
what it cost stays counted for that day and month.

### Getting the minutes out

| Format | How | Use |
| --- | --- | --- |
| **Word `.docx`** | Download button, or `GET /api/meetings/<id>/minutes.docx` | The one that matters. Tabled, circulated, put on letterhead, signed. Serif body with 明體 for the Chinese quotes, real tables for the action items. |
| Markdown `.md` | Download button, or `/minutes.md` | Pasting into Notion, Slack, a wiki, git. |
| JSON | `minutes.json` in the meeting folder | Feeding another system. Every resolution, motion and action as structured data with its evidence. |
| Plain text | `/transcript.txt` | The verbatim transcript. |
| Share sheet | "Share minutes" | AirDrop, WhatsApp, email — whatever the phone offers. |

### Retention

The recording lives at `gs://<bucket>/meetings/<id>/audio.wav`.

| `RETAIN_AUDIO_DAYS` | What happens |
| --- | --- |
| `0` | Deleted the moment the minutes are drafted. Strongest posture — you can tell the room the recording does not survive. |
| `30` (default) | Bucket lifecycle rule deletes it after 30 days. |
| `forever` | Kept indefinitely; `deploy.sh` tiers it Nearline at 30d, Coldline at 90d, Archive at 365d. |

Storage genuinely is not the constraint. 16 kHz mono is ~115 MB an hour, so a
two-hour meeting is about half a US cent a month, and a hundred of them roughly
fifty cents — pennies once tiered. The reason to bound it is that these are
recordings of colleagues' voices, and "indefinitely" should be a decision
somebody made rather than a default nobody noticed.

Retention is enforced by the bucket, never by application code: a deletion that
depends on the app remembering to run is a deletion that eventually does not
happen. Only objects whose names end in `audio.wav` age out — minutes and
transcripts are always kept. That includes the pieces of a long recording,
`meetings/<id>/pieces/NN.audio.wav`, which the app deletes itself once the
transcript is saved; the rule catches any a failed run leaves behind. It also
includes the converted audio of an uploaded recording that was never confirmed
(see [If the server restarts](#if-the-server-restarts)).
The `deleted/<id>` markers of [deleted meetings](#deleting-a-meeting) do not
end in `audio.wav`, so they never expire.

Whatever you set, the consent announcement on the pre-flight screen reads the
configured value, so it never tells the room something untrue.

## How the audio is referenced

By **seconds from the start of the recording**, and nothing else. There is one
audio file per meeting, so a timestamp is a complete address:

```
transcript segment   { start: 1290.4, end: 1296.1, speaker, text }
summary block        { start: 1200, end: 1500, heading, bullets }
evidence on a claim  { time: 912, quote: "我 second 呢個 motion" }
                              │
                              ▼
        byte offset = seconds × 32000   (16 kHz × 1 channel × 2 bytes)
```

`GET /api/meetings/<id>/clip?at=912` reads that byte range — from local
disk, or a ranged read straight out of Cloud Storage — and returns a few seconds
as a standalone WAV. A phone fetches kilobytes, not the 230 MB file.

**What a clip plays.** A quote carries only its start, so the server looks up
the transcript sentence (segment) it belongs to: the one that contains `at`,
or starts or ends within a second of it. The clip plays that sentence, from a
second before it to a second after, and at most 30 seconds. A quote late in a
long sentence starts a second before the quote instead, so the clip always
contains it. With no transcript, or no sentence near `at`, it plays `pad`
seconds either side (default 6, 2 to 30).

So every quote in the minutes, and every line of the transcript, has a play
button. That matters because the minutes are in English and the meeting was not:
the English is a translation nobody can check from the page. The quote lets you
check the words; the audio lets you check the quote.

### Transcript timing

The play buttons are only as good as the transcript's times, and the model's
times drift. On a 164-second test recording, the transcript ran from 0 to 176
seconds while the speech ran from 3.4 to 162.7: 4 seconds early at 80 seconds,
14 seconds late at 152. A clip cut by those times played the sentence next to
the quote.

So once the transcript is made, the server fits its times to the recording.
No model call is made; it costs nothing.

1. **The live text is the anchor.** Each live chunk was cut from the recording
   at a known time. The server matches the transcript's words to the live
   text's words. Where they match at one of the first or last four words of a
   live chunk, two words in a row, that point of the transcript is pinned to
   the chunk's time. Times between pins are scaled evenly between them.
2. **Without live text,** or when too little of it matches, a fit to the
   speech in the audio. Older meetings have no live text, and a spending limit
   can stop it. The transcript's first start goes to the first speech in the
   recording and its last end to the last speech, with everything between
   scaled evenly. The fit is skipped when it would stretch the timeline by
   more than 25% or shrink it by more than 20%, because then the ends probably
   do not correspond.
3. **Then each boundary moves to the speech.** Speech is found from the
   signal level of every 100 ms of audio, against the recording's own
   background level. Each start moves to the nearest place speech begins, and
   each end to the nearest place it stops, within a second, without running
   into the next sentence.

This needs the recording on the server's disk. A transcript made from the
bucket's copy after a cold start keeps the model's own times.

**One caveat.** Timestamps are *recording* seconds, not wall-clock. If you paused
for ten minutes, the timeline compresses and `01:00:00` in the minutes is not an
hour after the meeting started. Consistent everywhere, but worth knowing. The
pause positions are in `meta.json` if you need to map back.

## Pausing

Pause releases the microphone rather than muting the upload, so the phone's
recording indicator goes out and the room can see it has actually stopped —
during a break or an off-the-record aside that matters more than the tokens
saved. Paused time does not exist in the recording, so the timeline compresses;
the pause positions are kept in `meta.json` so a gap is visible rather than two
conversations being silently spliced together.

## The live transcript

It has two jobs, and the second one is easy to overlook.

1. **Mic check.** In the first minute you find out whether the person at the far
   end of the table is being picked up, while you can still move the phone.
2. **Scrollback.** At 01:30 you want to check what was said at 00:30. That is a
   real in-meeting need, and the final transcript does not exist yet.

For (2), scrolling an hour of raw transcript does not actually work — you have
to already know what word to search for. So every five minutes the live
transcript is folded into a **summary block**: a topic heading, two to four
bullets, and any decision that was actually reached. A two hour meeting becomes
about twenty scannable blocks, which is the default view. The raw transcript
sits behind a tab with a search box.

Those blocks are deliberately kept out of the minutes pipeline. They are formed
mid-discussion, before the outcome is known; the minutes are drafted
independently from the complete transcript.

Because of (1) the chunks start short and get longer. Every chunk re-sends the
same language rules, so at 20s the prompt overhead is nearly half the input
tokens. Ramping to 60s after three minutes takes a 2 hour meeting from 360 model
calls to 126, with no gap in coverage and arguably better rewind granularity —
fewer, more coherent blocks.

## Cost

For a **2-hour meeting** on the default models, audio being ~32 tokens/second.
These are estimates at the prices that apply **from 1 January 2027**:

| Stage | Model | Notes | Approx |
| --- | --- | --- | --- |
| Live pass | `gemini-3.5-flash-lite` | 126 chunks after the ramp | $0.16 |
| Full transcript | `gemini-3.5-flash-lite` | 230k audio tokens in, long transcript out | $0.14 |
| Rolling summary | `gemini-3.5-flash-lite` | ~24 blocks, text only | $0.03 |
| Roll call detection | `gemini-3.5-flash-lite` | a few short text calls | under $0.01 |
| Speaker names | `gemini-3.8-flash` | text only | $0.03 |
| Minutes | `gemini-3.8-flash` | transcript in, document out | $0.09 |
| | | | **~$0.46** |

Until 31 December 2026 the total is about $0.40. Halve it for a one-hour
meeting. Without the chunk ramp the live pass alone would be about $0.20.

**The transcript row may be low.** It allows about 28,000 tokens of transcript
out for two hours. The one measurement so far is higher: a 164-second test
recording of one person speaking Cantonese without a break produced 2,073
transcript tokens, about 12.6 a second. At that rate two hours of continuous
speech is about 91,000 tokens, which makes that row about $0.30 and the total
about **$0.62** from January. A meeting with pauses produces less. The names
and the minutes read the transcript, so a longer one costs a little more there
too; that is not counted here.

The whole of that three-minute test meeting cost $0.031 at list prices, and
Google's token counts matched the app's own record of it.

The figures leave out thinking tokens, which are billed as output, and the
Chinese half of bilingual minutes. The app records the real cost per meeting
from Google's token counts, so check the **AI cost** line on a finished meeting
rather than this table.

An uploaded recording costs the same as a meeting of its length, less the roll
call detection. The confirm screen shows the most it can cost before anything
is spent.

Prices per 1M tokens on the global endpoint, from
[Google's pricing page](https://cloud.google.com/model-garden/pricing), checked
1 December 2026. Audio input costs the same as text input:

| Model | Input | Output |
| --- | --- | --- |
| `gemini-3.5-flash-lite` | $0.30 | $2.50 |
| `gemini-3.8-flash` through 31 December 2026 | $0.75 | $3.75 |
| `gemini-3.8-flash` from 1 January 2027 | $1.50 | $7.50 |

Any endpoint other than global costs 10% more per token.

The setting that changes the total most is `MODEL_TRANSCRIBE=gemini-3.8-flash`,
which adds about $0.43 from January and takes the total to **~$0.88**. At the
measured rate of continuous speech it adds about $0.73, to about $1.35. See
[Models](#models).

Context caching would be the obvious fix for the repeated prompt —
[cache reads are 10% of base input](https://cloud.google.com/blog/products/ai-machine-learning/vertex-ai-context-caching)
— but the repeated block here is only ~450 tokens, below the usual minimum
cacheable size. Not counted above.

Cloud Run scales to zero between meetings, so it costs nothing while idle.
Storage for a retained two-hour recording is about half a cent a month.

### Cold start

Node boots in well under a second; with container start, expect **roughly 2–5
seconds** the first time you open the app after a quiet period. That lands on
the home screen, before you have finished the setup form — by the time you press
Start the instance is warm, and the websocket connects to a running process.

The thing to watch is not the process start but what runs at boot. Because the
disk is empty on every cold start, the app restores from Cloud Storage — and if
that restored every document for every meeting it would get slower with each
meeting ever recorded. So boot restores **only the meeting index** (one small
`meta.json` each, fetched in parallel), and a meeting's transcript and minutes
are pulled down the first time you actually open it.

## Spending limits

**Why they exist.** In August 2026 about 18 minutes of test meetings cost about
GBP 5. The cause was most likely failed transcriptions being run again on cold
starts; that is not confirmed. A two-hour meeting should cost under a dollar
(see [Cost](#cost)), so a bill like that means work is being repeated. The
limits stop it going further, and the per-call record shows where the money
went.

Three limits, in US dollars at Google's list prices:

| Variable | Default | What it covers |
| --- | --- | --- |
| `SPEND_LIMIT_MEETING_USD` | `3.90` | One meeting, every stage and every retry. Live text, roll call detection and the rolling summary together may use at most half of it, so live text alone cannot use up the meeting's limit before the transcript and minutes |
| `SPEND_LIMIT_DAY_USD` | `5.00` | Every AI call in one UTC day |
| `SPEND_LIMIT_MONTH_USD` | `13.00` | Every AI call in one UTC month |

The defaults are about GBP 3, 4 and 10.

- **Estimates of Gemini only.** Worked out from the token counts Vertex returns
  and the prices in `server/src/pricing.ts`. Cloud Run, storage, tax, discounts
  and credits are not included. The real bill is on Google's billing page. A
  model missing from the price table is charged at $4 in / $20 out per 1M
  tokens, and any endpoint other than `global` at 10% more.
- **Set in the environment only.** On the Cloud Run service, or in `.env`
  locally. No request and no screen can raise them. Empty, or anything that is
  not a plain number, means the default, with a warning in the log. `0` switches
  AI off for that scope: no call is sent to Vertex at all.
- **Checked before every call, against the worst case.** Before each call,
  retries included, the app reserves the most that call can cost: every byte of
  prompt, system instruction and schema as one token, 32 tokens per second of
  audio, and the full output cap at the output price. If what is spent, plus
  every reservation for calls still in progress, plus this one would go over a
  limit, the call is refused. The checks run month, day, meeting, then the
  live-text half. Near a limit this can refuse a call that would in fact have
  cost much less.
- **Each call is tried at most four times**, 2, 4 and 8 seconds apart, and every
  attempt is reserved and settled on its own. Tried again: HTTP 429, 500, 502,
  503 and 504, and a failure that the next attempt may not hit: a connection
  dropped or refused, a DNS lookup that failed for now (`EAI_AGAIN`), a connect
  timeout, an unreachable network. Not tried again: any other HTTP error, such
  as a 400; a host name that does not exist (`ENOTFOUND`), which usually means a
  mistyped `GOOGLE_CLOUD_LOCATION` and fails the same way every time; and a call
  that got no answer for five minutes, or whose answer stopped arriving. Google
  may already be billing that one, and sending it again would likely take as
  long and cost up to four times as much. An error with neither a status nor a
  known network code is tried again only if its message mentions a timeout, an
  overload or one of those status numbers. The SDK reports a network failure
  only as "fetch failed", so the meeting's error adds the code, for example
  "draft-minutes failed after retries: fetch failed (ECONNRESET)". The code is
  read out of the error in `server/src/net-errors.ts`.
- **Settled after the call.** A response replaces the reservation with the
  measured cost, even when the response was no use, because Google bills it. An
  HTTP error releases the reservation: nothing is charged. So does a call that
  provably never left the server — connection refused, a failed DNS lookup, a
  connect timeout, an unreachable network — because Google never saw it;
  otherwise a short outage would fill the daily limit with four full
  reservations per call. A call that may have reached Google and got no answer
  (a connection dropped partway, a timeout waiting for the answer) charges the
  full reservation, marked as a guess (`"assumed": true` in `usage.jsonl`),
  because Google may have billed it. Each retried attempt of such a call is
  charged again.

### What happens at a limit

- **Recording carries on.** Audio is written to disk before any of this and
  never waits on it.
- **Live text pauses.** The recording screen shows "Live text has paused.
  Recording continues." and which limit was reached. Summary blocks stop too.
  The roll call still ends by itself after `ROLL_CALL_MAX_SECONDS`. For an
  uploaded recording, the rest of the read-through is skipped and the
  transcript starts (see [Spending limits on a recording](#spending-limits-on-a-recording)).
- **Transcription, name matching and drafting stop with a message** that names
  the limit, the amount spent, the limit itself and the variable that sets it.
  The meeting shows as failed. A redraft that hits a limit keeps the earlier
  minutes and shows the message above them.
- **Try again** carries on from where it stopped, once there is room: the next
  UTC day for the daily limit, the next UTC month for the monthly one, or after
  the variable is raised. The button shows the most the rest can cost, counting the
  meeting and monthly limits; a run that passes UTC midnight is checked against
  the new day. When a limit leaves no room for the next call, the button is
  disabled and names that limit; for the daily one it shows when it resets
  (00:00 UTC, also in local time).
- **Redraft the minutes** appears on finished minutes whose redraft failed for
  any reason except a spending limit. It reuses the saved transcript and speaker
  names, merges included (`POST /api/meetings/<id>/minutes/regenerate`) and shows its at-most
  cost the same way.

### Where the record lives

Every reservation and every settled cost goes into one JSON document per UTC
month: `usage/YYYY-MM.json` in the bucket, or `DATA_DIR/usage/YYYY-MM.json`
without one. Per-meeting and per-day totals are in the same document.

- **Deleting a meeting does not reset it.** The document is outside `meetings/`,
  so neither deleting a meeting nor the audio lifecycle rule touches it.
- **Without a bucket on Cloud Run, the record is on the instance's disk** and is
  lost at every cold start, so all three limits start again from zero. Use a
  bucket.
- **It fails closed.** If the record cannot be read or saved — no permission,
  the bucket unreachable, the document not in the expected format — no AI call
  is made, and the stage fails with "The record of AI spending could not be read
  or saved, so no AI call was made." A damaged document blocks every AI call
  until someone repairs or removes it by hand.
- **A crash can leave money counted that was not spent.** The reservation is
  saved before the call. If the instance dies before the real cost is recorded,
  the reservation stays in the document and counts as spent for the rest of that
  month, marked as a guess. Nothing clears it automatically. A normal shutdown
  writes out pending settlements first.
- **`npm run check` uses the same record**, under the id `preflight`: the daily
  and monthly limits apply, the meeting limit does not. With `GCS_BUCKET` in
  `.env` it shares the deployed service's record; without, it uses
  `DATA_DIR/usage` (`server/data/usage` by default) on the machine you run it
  on.

### Seeing what was spent

- **On a meeting:** "AI cost: about $0.22 (estimated)" on the minutes, the
  speaker review, the processing screen and the failed screen. Tap it for the
  cost by stage. If part of it is a reservation charged in full or a guessed
  price, it says so.
- **On the home screen:** "This month: $X of $Y · Today: $A of $B (estimated)".
- **`GET /api/usage`:**

  ```json
  {
    "month": "2026-12",
    "usd": 1.84,
    "limitUsd": 13,
    "day": { "date": "2026-12-02", "usd": 0.41, "limitUsd": 5 }
  }
  ```

  A 503 means the record could not be read. `GET /api/meetings/<id>` adds the
  same for one meeting as `usage` (total, limit, calls, cost by stage), and, on a
  failed meeting, `retry` (where it would continue from, and the most it can
  cost).
- **Per call:** `usage.jsonl` in the meeting folder.

The home line and `/api/usage` leave out calls still in progress.

## When processing is interrupted

Transcription, name matching and drafting run on the server after you press
Stop. If the instance dies partway — a deploy, a crash, Cloud Run reclaiming it
— the meeting is left at "Transcribing", "Identifying" or "Drafting" with
nothing running.

**Automatic resume, at most once.** The server restarts such a run when it boots,
one meeting at a time, and when anyone opens the meeting (the screen's status
poll counts). It does this at most once for each run a person started. Before
any model call, it records that the resume happened — with a bucket, in the
archived `meta.json`, with a write that only one instance can win. If that
cannot be saved, it does not resume, and looks again next time. A run
interrupted a second time is not restarted: the meeting shows as failed with
"Processing was interrupted more than once", and the work saved so far is kept.
Every run a person starts (Stop, confirming speakers, redraft, re-process, Try
again) has its one automatic resume.

The transcript is saved, and archived, before name matching starts. A run
interrupted during name matching or drafting therefore resumes with it rather
than paying to transcribe again. A run interrupted during transcription
transcribes again, but a recording transcribed in several requests (segments
without a bucket, pieces over an hour with one) keeps each finished part, and
pays only for the rest (see [Long meetings](#long-meetings)).

An uploaded recording interrupted while it is converted or read through is
covered in [If the server restarts](#if-the-server-restarts). A conversion is
resumed in the same way, at most once, but takes no run slot.

**The lease.** While a run is going, the server writes a heartbeat into
`meta.json` and archives it every `RUN_HEARTBEAT_SECONDS` (default 60). Another
instance treats the run as abandoned only when the heartbeat is older than
`RUN_STALE_SECONDS` (default 300). So after a crash a meeting can stay at
"Transcribing" for about five minutes before it is resumed, and during a deploy
the new revision leaves alone a run the old one is still doing.

**What can still happen:**

- The one automatic resume pays again for the stage that was interrupted.
- An instance that is still running but cannot write its heartbeat for
  `RUN_STALE_SECONDS` (the bucket unreachable, say) can have its run resumed by
  another instance while it carries on. Both pay.
- Reservations left by the instance that died count as spent (see above).
- Each Try again or re-process is a new run with its own automatic resume, so
  pressing it repeatedly pays each time. The spending limits are what bound that.

**Try again or re-process.** A failed meeting offers both:

| | Try again | Re-process the recording from scratch |
| --- | --- | --- |
| Endpoint | `POST /api/meetings/<id>/retry` | `POST /api/meetings/<id>/retranscribe` |
| Allowed when | the meeting failed | the meeting failed, is complete, or is waiting for speaker names; never for an uploaded recording nobody confirmed |
| Starts from | the stage that failed, with the saved transcript and names. No saved transcript: transcription. No saved speaker list: name matching. A failed conversion: converting, which is free and ends at the confirm screen | transcription |
| Speaker names, merges and non-participants set by a person | kept when it carries on from drafting | replaced |
| Needs the recording | only if it has to transcribe | always |
| Cost shown | "at most $X": every remaining call retried to its last attempt, capped at what the meeting and monthly limits still allow. A failed conversion: "Nothing is spent" | none |
| After a resume on another instance | carries on from the stage saved in the bucket, never an earlier one | transcription |

**At most two runs at once.** Two transcriptions or drafts can run at once on a
server process — on the service as a whole, given `--max-instances 1`. A third
that a person starts is refused with "2 meetings are already being processed on
this server" and changes nothing. Converting an uploaded recording, and
converting it again, take no slot. Pressing Stop is never refused: its
transcription waits for a free slot, as automatic resumes do. Starting a run on
a meeting that is already being processed — on this instance, or on another one
whose heartbeat is recent — is refused with "already being processed".

**Size caps on new meetings.** Everything typed on the setup screen goes into
every prompt the meeting sends, so its size is a cost. Anything too long is
refused with a message, not shortened:

| Field | Cap |
| --- | --- |
| Title, body, location, date, chair, secretary | 200 characters each |
| Agenda | 50 items |
| Expected attendees, apologies | 60 names each |
| Each agenda item or name | 300 characters |
| A speaker's name or role, when confirming speakers | 200 characters, counted after line breaks and runs of spaces collapse to one space |
| The whole request that creates a meeting | 64 kB |

## Models

Checked 1 December 2026 on Google's Vertex / Agent Platform pages. Each pipeline
stage has its own model:

| Variable | Default | Stage |
| --- | --- | --- |
| `MODEL_LIVE` | `gemini-3.5-flash-lite` | Live transcript on screen |
| `MODEL_DIGEST` | `gemini-3.5-flash-lite` | Rolling summary, and roll call detection |
| `MODEL_TRANSCRIBE` | `gemini-3.5-flash-lite` | The verbatim transcript with speakers |
| `MODEL_IDENTIFY` | `gemini-3.8-flash` | Matching voices to names |
| `MODEL_MINUTES` | `gemini-3.8-flash` | Drafting the minutes |

**Why they differ.** The live transcript and the summary blocks never enter the
record, so they run on the cheaper model. The names and the minutes are the
record, and both are text-only calls that cost little on the larger model.

**The transcript is on Flash-Lite pending a comparison on a real recording.**
Nothing here has been run against real Vertex yet with these models, and no
published Cantonese comparison of the two was found, so neither is claimed to be
better at it. To upgrade the transcript:

```bash
MODEL_TRANSCRIBE=gemini-3.8-flash
```

Run `npm run check -- recording.m4a` with each setting and compare the results.

**`gemini-3.6-flash`, the previous default, is being retired.** New and inactive
Vertex projects have been blocked from it since 19 November 2026, and it shuts
down on 28 January 2027. An old `.env`, or a `MODEL_*` variable set on Cloud Run,
overrides the new defaults and keeps it in use. Update the `.env`, and follow
[the upgrade steps in DEPLOY.md](DEPLOY.md#upgrading-to-a-model-per-stage) for a
deployed service.

Model IDs come from the environment and are referenced from one config object.
They must be Gemini 3 or later, because the app sets thinking by level rather
than by token budget. Where a stage asks for `MINIMAL` thinking and the model
rejects it, the app sends `LOW` instead.

## Layout

```
server/src/
  index.ts            HTTP + websocket, job orchestration
  config.ts           all env and audio constants
  types.ts            the shared types
  env.ts              reads .env from the repo root and server/
  live-session.ts     the live steps: live text, summaries, roll call
  upload.ts           Use a recording: upload, convert, confirm, read through
  convert.ts          ffprobe and ffmpeg, run without a shell
  align.ts            fits transcript times to the recording
  http-errors.ts      error answers in plain English
  store.ts            one directory per meeting, no database
  gcs.ts              the bucket: archive and restore, the recording, pieces,
                        delete markers
  meeting-delete.ts   deleting a meeting, here and in the bucket
  space.ts            free space in DATA_DIR, counting Cloud Run's memory limit
  wav.ts              PCM framing
  gemini.ts           Vertex client, retries, JSON coercion
  net-errors.ts       reading the network reason out of an error: the code,
                        and whether the request ever left the server
  spend.ts            reserve before each call, settle after, usage.jsonl
  ledger.ts           the monthly spending record and the limit checks
  pricing.ts          list prices per model
  estimate.ts         the most a run can cost: a failed meeting finishing, or
                        an uploaded recording
  prompts.ts          ← the actual product. Language rules, grounding rules,
                        formal-minutes house style.
  pipeline/
    live.ts           20s chunk → rough text
    digest.ts         live text → summary block
    rollcall.ts       have the introductions finished?
    transcribe.ts     full recording → diarized transcript, in pieces if long
    identify.ts       roll-call → real names; merges, voices that are not
                        participants, and the voice samples to listen to
    minutes.ts        transcript → formal minutes + markdown
    docx.ts           minutes → Word document
web/src/
  lib/recorder.ts     AudioWorklet → 16 kHz PCM (see the comment on why not
                      MediaRecorder)
  lib/uplink.ts       websocket with reconnect and a bounded backlog
  lib/upload.ts       sending a file in 8 MiB pieces, with retries and resume
  lib/wakeLock.ts     keeping the phone awake
  components/LiveFeed.tsx  live text and summaries, for both kinds of meeting
  components/SpeakerCard.tsx  one voice on the Who was speaking? screen
  components/ClipButton.tsx   the play button for a clip; one plays at a time
  screens/            setup → preflight → recording → speakers → minutes, or
                      setup → upload → confirm → processing → speakers → minutes
```

```bash
npm test         # no credentials needed
npm run typecheck
npm run check    # the only thing that talks to Vertex
```

Five suites, none of which touch Vertex. `npm test` runs them through
`server/scripts/test.mjs`, which loads `no-network.mjs` into every process,
including the smoke test's server, and fails the run if anything tries to
connect off this machine. It also sets `MINUTES_IGNORE_DOTENV=1`, so neither
`.env` file is read:

| Suite | What it exercises |
| --- | --- |
| `units.mjs` | WAV framing byte by byte, sample-boundary offsets, the chunk ramp, finding speech in the audio and fitting transcript times to it, the Markdown renderer, and the Word document — inflated from the zip and asserted against parsed XML, because grepping compressed bytes proves nothing about what Word opens. |
| `pipeline.mjs` | The model stubbed out, so everything *downstream* of a Gemini call runs: shifting segment timestamps into meeting time, de-duplicating the overlap seam, carrying speaker labels between segments, rejecting a hallucinated speaker, backfilling the minutes header, raising a review flag for every unnamed voice, unowned action and unclear vote, choosing the voice samples, merged and non-participant voices reaching the minutes prompt and the attendance lists, and a long recording transcribed in pieces, resumed and tried again. |
| `spend.mjs` | Spending limits, settlement, the monthly record (with conflicts and storage failures forced), automatic resume and Try again, deleting a meeting (the marker in the bucket, a failed delete, and work still running when the delete lands), with the model call stubbed and any connection off this machine refused. |
| `upload.mjs` | Use a recording and the `.env` loading: every upload route, the conversion, the read-through, resume and Try again, the stop at Who was speaking?, the rules for confirming speakers and the abandoned-upload sweep, with small fake `ffprobe` and `ffmpeg` programs, so neither needs to be installed. A last part runs the real programs over files they make themselves, when they are installed. |
| `smoke.mjs` | A real server, real HTTP, a real websocket carrying real synthetic PCM. Audio lands on disk to the byte, roll call / pause / resume move the state machine correctly, clips extract at the right offsets, traversal is refused. |

**What none of them can tell you** is whether the prompts work — whether Gemini
keeps Cantonese in 口語, holds speaker labels across two hours, or resists
turning an argument into a decision. That is judgement, not logic, and only a
real recording answers it. That is what `npm run check -- recording.m4a` is for,
and it should be the first thing you run.

## Known limits

- **One server instance.** Not a code limit — the server is per-meeting-id
  throughout and two concurrent meetings would work on one instance. The cap is
  `--max-instances 1`, because audio streams to instance-local disk and a second
  instance could not see the first's recording. Lifting it means streaming audio
  to Cloud Storage instead.
- **Reloading the page mid-meeting loses the session.** The recording on the
  server is safe, but the browser cannot re-attach to it; you would need to stop
  and start a new one. An uploaded recording is different: reload, open the
  meeting, and choose the same file to carry on the upload.
- **An uploaded recording is at most four hours** (`UPLOAD_MAX_SECONDS`) and
  500 MB (`UPLOAD_MAX_BYTES`).
- **Cloud Run cuts a request at 60 minutes**, and a websocket is one request. A
  longer meeting sees a reconnect on the hour — the client buffers across it, so
  no audio is lost, but you will see the status pill flicker.
- **The queue is capped at ~5 minutes** of buffered audio when the connection
  drops. Longer than that and the oldest audio is discarded rather than killing
  the tab.
- **No login.** So the service is kept private: see the
  [privacy note](#privacy). While it is, a phone cannot open it.
- **Two post-meeting runs at once.** A third is refused until one finishes,
  except Stop, which waits. See
  [When processing is interrupted](#when-processing-is-interrupted).
