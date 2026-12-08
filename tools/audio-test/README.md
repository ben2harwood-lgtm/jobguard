# JobGuard audio test: spoken quotes with site noise through the real speech route

Ben's go: 8 Dec 2026, 17:23 UK ("We're a go for everything"). Cap: £20. Real cost: about 3,000 Workers AI Neurons, which is
under 5p at Cloudflare's paid rate and inside the free 10,000 a day. It runs only on the Mac session
"Run the $35 voice test on the Mac".

## What it does
1. `make-audio.mjs` (free, Mac only): the 30 quotes in `cases.json` are spoken by macOS `say` (voice Daniel, en-GB) at
   16 kHz. Each is mixed with synthetic site noise (pink noise, hammer knocks, a drill) and encoded as AAC `.m4a`
   (audio/mp4, the same type Safari records). The default levels are `clean` and `8` (8 dB speech over noise, a busy
   site). Add `3` for a drill next door, which costs about 1,500 more Neurons.
2. `run.mts` (uses the existing Workers AI account): each clip goes through the REAL `transcribeClip` from
   `apps/web/app/lib/hosted-speech-server.ts`. It uses the same Nova-3 settings, the Whisper fallback, the audio-length
   checks, and the shared 6,000-Neuron daily quota, all through the preview's relay on 127.0.0.1:3402.
   - It does not sign in or touch the preview's database or screens.
   - It stops itself at `--max-neurons` (default 3,000), on any refusal, and as soon as the route falls back to Whisper.
   - It saves Nova's raw words (with their confidence) for the Q134 unclear-words work.
3. `grade.mjs` (free, offline): both quote readers read every transcript and are graded against the truth.
   - WRONG means a price was saved that the builder never meant. This must be 0.
   - ASKED means a row was left open or a question was asked, which is fine.
   - RIGHT means every price was saved.

## When to run
The 6,000-Neuron quota is shared with the Tommy preview and resets at midnight UTC (midnight UK in December). To be sure
Tommy's demo keeps Nova, **run it after Tommy's demo tonight, or after midnight UK**.

## Steps (Mac session, from this folder; the preview must be up so its relay answers on 3402)
```
node make-audio.mjs                       # 60 clips; prints the Neuron estimate
npx tsx run.mts --repo ~/Claude/Projects/jobguard-tommy-preview --preflight   # free: checks every clip the way the route will
npx tsx run.mts --repo ~/Claude/Projects/jobguard-tommy-preview               # sends them (about 6 minutes of audio)
node grade.mjs  --repo ~/Claude/Projects/jobguard-tommy-preview               # needs packages/ai/dist built there
```
Send back `results/raw-*.jsonl` and the graded summary. The builder thread re-grades the raw file with the newest readers
(Q137, Q134).

Checked in the cloud on 8 Dec with a fake relay and stand-ins for `say`/`afconvert` (ffmpeg):
- every clip passes the route's own audio checks;
- the driver goes through `transcribeClip` and the relay protocol;
- the grader runs on both readers.
