# Second Ear: demo video script

Target length: **2:45 or less** (rules: under 3 minutes, public on YouTube, English or English subtitles,
must show real footage of the device/call, no copyrighted music, no third-party trademarks).

Timing below adds up to 2:45 exactly. If a take runs long, cut from scene 6 or scene 8 first.

## Scene table

| Time | Visual / footage to record | Voice-over (English) | On-screen text |
| --- | --- | --- | --- |
| 0:00-0:10 (10 s) | Close-up of a phone, hand dials the number. Cut to the phone ringing, then a hand with one earbud. | "Some phone calls are built so you give up. What if you had a coach in your ear, one the other side can't hear?" | "Second Ear: a coach in your ear during hard phone calls" |
| 0:10-0:25 (15 s) | Remotion title card: a "Cancel subscription" scenario, hold music implied by a waveform (no real music). Then the phone screen showing a call timer. | "Cancelling a subscription or getting a refund by phone is designed to be hard. Retention scripts, discounts, fees. Many people give up without a confirmation number." | "Cancel by phone? Many give up before they get a confirmation number." |
| 0:25-0:40 (15 s) | Screen recording of the Mac or phone: call the Twilio number, intake voice asks what you want. Caller says: "I want to cancel my gym membership." | "Second Ear is an AI agent on a Twilio phone number. You call, tell it your goal, and it puts you on the call together with a whisper-only coach that only you can hear." | "+1 (667) 213-1860" then "Goal first. Then the call." |
| 0:40-1:20 (40 s) | Real phone call, filmed from behind or over the shoulder so the phone and earbud are visible. Caller talks to "Dana", the practice counterpart. Captions show Dana's lines (top, white) and whispers (bottom, yellow `#f2d27c`) at the moment they are heard. Audio: record the earbud whispers with a mic in or against the earbud, plus the caller's own voice. | "The counterpart here is Dana, a mock agent from a made-up company called FlexFit. She offers fifty percent off, a pause, or says come in person. The coach whispers short lines, eight words at most: 'Decline. Say: cancel today, please.' 'Ask to cancel by phone, now.' 'Refuse the fee. Cancel without it.'" | Captions: "Dana (FlexFit, fictional demo company)" and "Whisper: only you hear this" |
| 1:20-1:35 (15 s) | Same call ends. Phone audio of the spoken recap. Then the receipt page `/r/:code` on a phone or Mac screen (new take, see recording list). | "When Dana leaves, the coach speaks a recap: up to three points and a six-character receipt code, spelled twice. The receipt page shows what was said and decided. It has no phone number on it." | "Recap + receipt code" and "/r/CODE (noindex)" |
| 1:35-2:00 (25 s) | Mac screen recording of https://second-ear.bayutrisnapati.my.id, press "Call from browser", allow microphone, show the call timer. Whisper text visible as a yellow caption while it is heard. 20-30 s of live call; trim to 25 s. | "No phone handy? The same call runs from your browser with the Twilio Voice JavaScript SDK. Same intake, same Dana, same whispers, heard only by you." | "Call from browser" and the live whisper caption |
| 2:00-2:20 (20 s) | Remotion animation of the Mermaid component diagram from `docs/architecture.md`, built up in this order: caller, Twilio number, ConversationRelay intake, Conference, Dana leg, coach leg (whisper arrow to the caller only), server, Anthropic. Use the teal theme. | "Under the hood: Twilio Programmable Voice and TwiML take the call. ConversationRelay runs three voice legs: intake, Dana, and the coach. A Conference holds the caller and Dana. The coach joins through the Participants API with coaching set to true, so its whispers go only to the caller. Anthropic models write Dana's replies and the coach's lines." | "Programmable Voice, TwiML, ConversationRelay, Conference + Participants API (`coaching=true`), Voice JS SDK" |
| 2:20-2:35 (15 s) | Remotion text card with two bars (Dana, coach) and a small "small sample" tag. Then a quick card of guardrails. | "We measured this on production, in a small sample: one phone session and one browser session. Dana replied in about one second at the median. The coach was about 1.1 seconds. Calls are capped at six minutes, with a daily budget of two dollars." | "Small sample: 1 phone + 1 browser session. Dana median ~1.03 s. Coach median ~1.13 s." and "Limits: 6 min per call, $2/day budget" |
| 2:35-2:45 (10 s) | Phone screen with the number, then the URL. Teal end card with the repo URL. | "Second Ear. Call it, say what you want, and you are not alone on the line." | "+1 (667) 213-1860" / "second-ear.bayutrisnapati.my.id" / "github.com/Akar-Samudra-Artifisial/second-ear" |

Total: 2:45.

## Honest limits to say or show (pick at least one on screen)

* The counterpart is always the mock Dana. The mode for a real company call is not released yet.
* One scenario (cancel/refund), in English and Indonesian.
* Sessions are in server memory. A server restart drops calls.
* The coach cannot whisper to a real human on the line without per-party transcription.
* "FlexFit" is a fictional brand made for the demo.

## Footage list

### Bayu must record (real device)

1. **Phone call, full take** (about 60 s of usable footage). Phone dials +1 (667) 213-1860, goes through intake, talks to Dana. Film the phone and an earbud in the same shot.
2. **Whisper audio.** Capture what the earbud plays: a small mic against the earbud, or a second phone recording next to it. The audio must make the whisper audible and the live caller voice clear.
3. **Receipt screen.** A *new* take, so we do not reuse the old one. Use fake personal details only. Do not say a real email, name, or address on the call. Film the `/r/:code` page after the call.
4. **Browser call.** Mac screen recording of https://second-ear.bayutrisnapati.my.id, "Call from browser", 20-30 s with whisper visible.
5. **Mac system audio** for the browser call (so the whisper is heard on the recording).
6. A quick hook shot: hand with a phone ringing and the earbud going in.

Do not reuse the receipt from the earlier call that contained a fragment of a personal email and a misheard transcript.

### Remotion can produce

* Title and problem cards (scenes 1-2 overlays).
* Captions for Dana and whispers (white and yellow `#f2d27c`), timed to the audio.
* Architecture animation from the Mermaid diagram (teal `#0d6b63` light / `#5ccfc1` dark, system font).
* Latency and guardrail cards (scene 8). Show the "small sample" label.
* End card with number, URL, repo URL and license.

## Voice-over and subtitles

* Generate the voice-over with Cartesia (load skill `cartesia-voice`). Use an English voice for the video. Read the script in one pass per scene so timing stays tight.
* Burn English subtitles into the video (the voice-over is already English; subtitles help judges who watch muted).
* The real call audio (caller, Dana, whisper) is not the voice-over. Mix it under the voice-over where it overlaps, and caption it.
* No music with copyright. Use no music or a license-free track you can prove.
* No third-party logos or trademarks. Twilio and Anthropic appear only as factual names in text. FlexFit is fictional; say so on screen once.

## Pre-publish checks

* Length is under 3:00 on YouTube (aim for 2:45 or less).
* Video visibility is Public.
* Every number on screen matches the table above and keeps the "small sample" label.
* No personal data, phone numbers other than the demo number, SIDs, or keys on screen.
