# Phone check: recording through a call, an app switch and a locked screen

The automated tests drive the recorder with fake browser objects. They cannot
say what a real phone does when a call comes in. This check does, on an
iPhone (Safari) and an Android phone (Chrome). It takes about 20 minutes per
phone.

What the app is meant to do is in the README:
[When a call takes the microphone](../../README.md#when-a-call-takes-the-microphone).

## Before you start

- **A build that has this change, reachable from the phone over HTTPS.** The
  deployed service is private, so a phone gets `403`. Use the private tunnel
  to your laptop from
  [Getting it onto a phone](../../README.md#getting-it-onto-a-phone).
- **A second phone** to call the test phone from.
- **Do Not Disturb off** on the test phone, for this check only. The calls
  have to ring.
- **Cost.** Each run is a short meeting: live text while recording, then a
  transcript and minutes when you end it. The three-minute test meeting in
  [Cost](../../README.md#cost) came to $0.031. Ending each run with **End
  meeting** is what makes the gap rows checkable; that is where most of the
  cost is.
- Open the app **in the browser, not from the home-screen icon**, with
  `?debug=1` on the end: `https://<your-host>/?debug=1`. The recording screen
  then shows **Recorder events (newest first)**. Screenshot it after each
  step. A reload clears it.
- Note the phone model, the OS version and the browser version.

For each run: create a meeting, go through pre-flight, and talk (or play
speech) at the phone the whole time, so the live text and the transcript show
what was and was not recorded. Say the time aloud ("it is now ten forty")
before and after each interruption.

On the pre-flight screen, check the banner: "Turn on Do Not Disturb or a Focus
mode on this phone. A call can take the microphone." On the iPhone it adds "On
iPhone a call stops the recording until you come back to this page."

## What every run should show afterwards

End the meeting, let the minutes finish, then check:

1. **Show transcript** on the minutes screen has a row where the
   interruption was: "Not recorded for about N min — <cause>". N is at least
   1, even for 10 seconds. The cause matches the reason the paused screen gave
   ("the microphone was taken, probably by a call", "the microphone stopped" or
   "no sound reached the app").
2. **Download transcript** (`transcript.txt`) has the same row, with the
   position in brackets: `[03:10] Not recorded for about 1 min — …`.
3. The words said just before the interruption are in the transcript. Play
   the line before the gap row: it should end where you stopped speaking, not
   earlier.
4. The minutes do not run the two sides of the gap together as one
   discussion.
5. A run with no pause has no row.

Write down any run where the screen said **recording** while the call held the
microphone. That is the failure this change exists to prevent.

## The runs

Each run lists what should happen. If something else happens, screenshot the
event log: it says what the phone actually did.

### 1. A call answered mid-recording, then hung up

Record for a minute. Call the test phone, answer it, talk for about 30
seconds, hang up, and go back to the app if the phone left it.

**Android, expected:** within a second of answering, the phone vibrates and
the screen shows "Recording paused: the phone's microphone was taken, probably
by a call." with "Everything up to mm:ss is saved." The clock stops. After you
hang up, recording continues by itself, and the banner says "Recording
continued. Less than a minute was not recorded." (or "About N min…").

Log, oldest first: `track mute`, `interrupted: muted`, `pause request (muted)`,
`pause request ok`; after hanging up, `track unmute`, `restored: muted`,
`continue: the cause cleared`, `capture continued`, `resume request`,
`resume request ok`.

If instead the log shows `track ended` and `interrupted: ended`, the headline
is "the microphone stopped", and it needs one tap on **Continue recording**.
Note which one this phone does.

**iPhone, expected:** the same paused screen once you are back in Safari. No
vibration (Safari does not support it). It continues by itself if the audio
context runs again, or after one tap on **Continue recording**. The banner
afterwards is the same.

Log: `context interrupted` or `context suspended`, then
`interrupted: interrupted` or `interrupted: suspended`. Back in Safari:
`page visible`, then either `context running`, `restored: …`,
`continue: the cause cleared`, or, after a tap, `continue: tapped`,
`context resume requested`, `capture continued`. A `watchdog: no audio for N s`
and `interrupted: stalled` instead means only the watchdog caught it; note
that.

Note how long the call lasted against the minutes the banner and the gap row
give. On iPhone they may be shorter if the phone only noticed when you came
back.

### 2. A call declined

Record for a minute. Call the test phone and decline it while it rings.

**Expected on both:** no pause, or a short one that continues by itself. Log:
nothing, or `interrupted: …` followed by `restored: …` and
`capture continued`. If the paused screen stays and needs a tap, note the
reason and the log. Afterwards: no gap row, or one of about 1 min.

### 3. Switch to another app for 10 seconds

Record for a minute. Switch to another app (not one that uses the microphone),
count to 10 aloud, and come back.

**Android, expected:** no pause. Log: `page hidden`, `page visible`, and
nothing else. The words said while you were away are in the transcript, and
there is no gap row.

**iPhone, expected:** either no pause, as on Android, or a pause on coming
back. Log: `page hidden`, `page visible`, then `context interrupted`,
`context suspended` or `watchdog: no audio for N s`, then `interrupted: …`.
Continue as the screen says. If it paused, the words said while away are not
in the transcript, and there is a gap row there.

### 4. Lock the screen for 10 seconds

Record for a minute. Press the side button to lock, count to 10 aloud, unlock,
and go back to the page.

**Expected:** as run 3, on each phone. Also check that the "Screen may sleep"
warning is not showing before you lock it: the app is holding the wake lock.
After unlocking it may show for a moment, then go, as the lock is taken again.

### 5. A call during the roll call

Start a meeting. While the screen says "Ask everyone to say their name", call
the test phone and answer it for about 20 seconds, then hang up.

**Expected:** the paused screen as in run 1. When recording continues, the
screen is back on the roll call ("Step 1 · roll call"), not the meeting. The
roll call still ends by itself, or with **Skip ahead**. Log as in run 1.

If the log shows the roll call ended while paused, recording continues on the
meeting screen instead. That is also correct.

Afterwards: a gap row sits among the introductions, and the names said before
and after the call are both in the transcript.

### 6. Tap Continue recording while still on the call

Record for a minute. Answer a call. While still on it, go back to the app and
tap **Continue recording**. Then hang up and tap it again if it is still
paused.

**Expected while on the call:** nothing is recorded, and the screen ends up
paused. Either it says "The microphone is still in use. Finish the call, then
tap Continue recording.", or it continues for a moment and pauses again at
once. Log: `continue: tapped`, then `the held mic cannot continue` (the app
lets the kept microphone go and asks for it again), and then either no
`resume request` at all, or `track muted at the start` or `interrupted: …`
from the new microphone, with `resume request ok` followed straight away by
`pause request (…)`.

**After hanging up:** recording continues, by itself or with the second tap.

**Not expected:** the screen saying recording while the call is still on, with
the clock moving and the level meter flat. That would put the call's silence
into the recording.

Afterwards: one gap row at that position, not two.

## Reporting

For each run and phone: what the screen did, the event log screenshot, the gap
row (or none), and whether the words around the gap are in the transcript.
Compare the gap's minutes with what you said aloud.
