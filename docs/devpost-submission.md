# Second Ear: Devpost submission draft

## Tagline

A coach in your ear during hard phone calls. Only you can hear it.

## Stage-one summary (what this is)

Second Ear is an AI agent connected to a Twilio phone number: +1 (667) 213-1860. You call it, tell it your goal, and it puts you on a call together with a whisper-only AI coach that only you can hear. It uses Twilio Programmable Voice and ConversationRelay.

## Description

### Inspiration

Cancelling a subscription or asking for a refund by phone is often made hard on purpose. Many people give up without a confirmation number. We wanted someone on your side during that call, who can tell you what to say next, in real time, without the other side hearing it.

### What it does

1. You call +1 (667) 213-1860, or press "Call from browser" at https://second-ear.bayutrisnapati.my.id.
2. A short intake asks what you want. Say, for example, "I want to cancel my gym membership."
3. Second Ear puts you on a call with a practice counterpart: Dana from FlexFit. Dana is a mock bot. FlexFit is a fictional brand made for this demo.
4. Dana tries retention tactics: a 50% discount, a pause, or asking you to cancel in person.
5. The coach whispers short lines, eight words at most, only to you. Examples: "Decline. Say: cancel today, please." "Ask to cancel by phone, now." "Refuse the fee. Cancel without it."
6. When Dana leaves, the coach speaks a recap of up to three points and a six-character receipt code, spelled twice. A receipt page at `/r/:code` shows the outcome. It is not indexed by search engines and it shows no phone number.

### How we built it

* **Twilio Programmable Voice and TwiML.** The phone number and the browser button both reach TwiML webhooks (`<Connect>`, `<Dial><Conference>`, `<Say>`). Every webhook checks the `X-Twilio-Signature`.
* **ConversationRelay.** Three voice legs use it: the intake, Dana, and the coach. Each has a WebSocket on our server.
* **Conference and Participants API.** The caller joins a per-session Conference. Our server adds two AI legs with the Participants REST API. The coach leg uses `coaching=true` and `callSidToCoach`, so its whispers go only to the caller.
* **TwiML Apps.** Each AI leg and the browser call go through their own TwiML App.
* **Twilio Voice JavaScript SDK 2.19.0 and Access Tokens.** These power the browser call.
* **Calls and Balance APIs.** The Balance API is checked as a guardrail.
* **Anthropic.** Claude models write Dana's replies and the coach's whispers. A scheduler decides when a whisper can be spoken without talking over you.
* **Node.js server** (Express and `ws`) with the architecture in `docs/architecture.md`.

Guardrails: 6-minute call limit, 3 calls per caller per day, 25 calls per day in total, 2 parallel sessions, a $2 daily budget, and Cloudflare Turnstile for browser calls. Cost is about $0.154 per minute for a phone call and about $0.14 per minute for a browser call. A 3-minute call is about $0.46, not counting Anthropic.

### Challenges

* The coach hears the mixed conference audio, so its own speech-to-text is not useful. The server keeps labelled text of each side instead.
* Whisper timing. A whisper that arrives while you are talking is useless. A scheduler decides when it is safe to speak. After we fixed the scheduler, whispers reached the browser caller in 5 of 8 turns (before: 1 of 7).
* Keeping latency low across three AI legs.
* Making the demo safe to leave public: limits, budget, and a kill switch.

### Accomplishments

Measured on production (small sample: one phone session and one browser session):

* Dana's reply: median about 1.03 s (max 1.67 s, 8 turns).
* Coach: median about 1.13 s (max 1.18 s, 7 LLM turns).
* Whispers delivered: phone 8 of 9 turns; browser 5 of 8 turns.

A real call, from a real phone, with an AI coach only you can hear.

### What we learned

Twilio Conference coaching is a good fit for a "second ear": one leg can be heard by one person only. We also learned that the hard part is not the LLM, but the timing of what you say and when.

### What's next

* A real-company mode. It is **not released yet**: today the counterpart is always the mock Dana.
* More scenarios beyond cancel/refund (today: one scenario, in English and Indonesian).
* Whispering to a real human counterpart, which needs per-party transcription.
* Sessions that survive a server restart (today they live in memory, and a restart drops calls).

## Built With

Twilio Programmable Voice, TwiML, Twilio ConversationRelay, Twilio Conference and Participants API, TwiML Apps, Twilio Voice JavaScript SDK, Twilio Access Tokens, Twilio Calls and Balance APIs, Anthropic Claude, Node.js, TypeScript, Express, WebSocket (`ws`), Cloudflare Turnstile, Mermaid (diagram), Remotion (video).

## Try it

* **Phone:** +1 (667) 213-1860 (free for judges until 16 Feb).
* **Browser:** https://second-ear.bayutrisnapati.my.id, press "Call from browser".
* **What to say:** "I want to cancel my gym membership." Then talk to Dana and listen for whispers.
* **Limits:** 6 minutes per call, 3 calls per caller per day, 25 calls per day in total, 2 sessions at once, $2 daily budget. If the limit is reached, the call is refused. Please try again the next UTC day.
* **Repo:** https://github.com/Akar-Samudra-Artifisial/second-ear (MIT license).
* **Video:** TODO (YouTube link).

## Track (proposal)

Track 1: Voice AI Agent. This is a proposal; confirm against the track list on twilio.devpost.com before submitting.

## Judging criteria, mapped

* **Technological Implementation:** ConversationRelay for three legs, Conference coaching through the Participants API, TwiML Apps, Voice JS SDK, signature validation.
* **Design:** one whisper of eight words at most, spoken at a safe moment, with a spoken recap and a receipt.
* **Potential Impact:** people who give up on cancellations and refunds by phone.
* **Innovation/Idea:** a whisper-only coach built from Conference coaching and AI legs.
* **Presentation:** a 2:45 video with real call footage, a public repo, and an architecture diagram (`docs/architecture.md`).

## Submission checklist

- [ ] Repo is public and a LICENSE file is visible on the repo page.
- [ ] Video is on YouTube, **public**, under 3:00 (target 2:45), English or English subtitles, shows real call footage, no copyrighted music, no third-party trademarks.
- [ ] Architecture diagram attached (from `docs/architecture.md`).
- [ ] Phone number +1 (667) 213-1860 is active until 16 Feb, and tested from a different phone.
- [ ] Text description pasted, with repo URL and video link.
- [ ] Track chosen (proposal: Track 1).
- [ ] If needed: request the Twilio $25 promo no later than 22 Jan 2027, 12:00 PT.
- [ ] No personal data, SIDs, or keys in the repo, the video, or the text.

## Notes for Bayu (Bahasa Indonesia)

Hal yang butuh keputusan atau tindakan:

1. **Kartu privasi `landing.ts:190`** sudah diganti: kini menyatakan kode Second Ear tidak merekam/menyimpan audio, sedangkan Twilio dan layanan AI memproses audio/teks. Pengaturan rekaman Twilio **sudah dicek 2026-12-24** (GET read-only via REST API): nomor +16672131860 tanpa recording, 0 Recordings, 0 Transcriptions di akun, TwiML tanpa `<Record>`/transcription. Klaim benar. Opsional: hapus TwiML App lama `earpiece-spike-coach` (URL trycloudflare usang) di Twilio Console.
2. **Kartu `landing.ts:192`** sudah diganti: tidak lagi menjanjikan disclosure otomatis, hanya menyebut Dana (bot AI), pelatih AI yang hanya terdengar olehmu, dan mode panggilan ke pihak nyata belum dirilis.
3. **Take baru untuk video.** Jangan pakai receipt `Q2ZQBF`: isinya fragmen email pribadi dan salah dengar ASR. Rekam ulang dengan data palsu. Daftar footage ada di `docs/video-script.md`.
4. **Track:** Track 1 hanya usulan. Cek daftar track resmi di twilio.devpost.com.
5. **Isi TODO:** link YouTube (URL repo publik sudah terisi: https://github.com/Akar-Samudra-Artifisial/second-ear).
6. **Nomor untuk juri:** pastikan aktif sampai 16 Feb dan kuota harian cukup (juri bisa kena batas 25 panggilan/hari).
7. **Promo Twilio $25:** minta paling lambat 22 Jan 2027, 12:00 PT bila perlu.
8. **Angka latensi:** sampel kecil (1 sesi telepon + 1 sesi browser). Bila sempat, ukur lagi sebelum submit; angka di file ini harus diperbarui bila berubah.
