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

## Testing instructions for judges

Twilio products used: Programmable Voice, TwiML, ConversationRelay (three voice legs: intake, practice counterpart, coach), Conference with the Participants API (`coaching=true`), TwiML Apps, and the Voice JavaScript SDK with Access Tokens.

No account or sign-up is needed. Free access is kept until 16 Feb 2027, 17:00 PT.

* **Phone:** call +1 (667) 213-1860 (US number; international rates may apply to your carrier). Use headphones or an earbud so you can hear the whisper clearly.
* **Browser (no phone needed):** open https://second-ear.bayutrisnapati.my.id and press "Call from browser". Allow the microphone. Headphones are recommended.
* **What happens:**
  1. An intake voice asks what you want. Say: "I want to cancel my gym membership."
  2. You are joined to a call with Dana, a mock retention agent from FlexFit (a fictional brand). Dana offers discounts, a pause, or asks you to cancel in person.
  3. A coach whispers short tips, eight words at most, spoken as audio that only you can hear (Dana does not hear it). The coach is a text-to-speech voice; whispers are not shown on screen.
  4. When Dana leaves, the coach speaks a recap and a six-character receipt code. Open https://second-ear.bayutrisnapati.my.id/r/CODE to see the receipt.
* **Duration:** a call lasts up to 6 minutes. About 2 to 3 minutes is enough to hear the whole flow.
* **Limits:** 3 calls per caller per day, 25 calls per day in total, 15 browser calls per day, 2 sessions at once, and a $2 daily budget. If a limit is reached, the call gets a polite notice. Please try again after 00:00 UTC.
* **Not available yet:** calling a real company. The counterpart is always the mock Dana.
* **Repo:** https://github.com/Akar-Samudra-Artifisial/second-ear (MIT license).
* **Video:** https://youtu.be/L3DNg1bpo7c

## Track

Track 1: The Voice AI Agent (recommendation; Bayu to confirm). The project is a voice-first agent that starts from a phone call and runs a call workflow.

## Deadlines

* Submission: 25 Jan 2027, 17:00 PT (26 Jan, 08:00 WIB).
* Judging: 4 to 16 Feb 2027, 17:00 PT.
* Winners announced: 19 Feb 2027.
* Twilio $25 promo: request no later than 22 Jan 2027, 12:00 PT (23 Jan, 03:00 WIB). No fulfilment 23 Dec to 4 Jan.
* Source: https://twilio.devpost.com/rules

## Judging criteria, mapped

* **Technological Implementation:** ConversationRelay for three legs, Conference coaching through the Participants API, TwiML Apps, Voice JS SDK, signature validation.
* **Design:** one whisper of eight words at most, spoken at a safe moment, with a spoken recap and a receipt.
* **Potential Impact:** people who give up on cancellations and refunds by phone.
* **Innovation/Idea:** a whisper-only coach built from Conference coaching and AI legs.
* **Presentation:** a 2:47 video with real call footage, a public repo, and an architecture diagram (`docs/architecture.md`).

## Submission checklist

Submission deadline: **25 Jan 2027, 17:00 PT (26 Jan, 08:00 WIB).** Verified 2026-12-24 unless marked otherwise.

- [x] Repo is public and a LICENSE file (MIT) is detected by GitHub and visible on the repo page.
- [x] Project is new: first commit `fe49310` is dated 2026-12-06, after the 1 Dec 2026 cutoff.
- [x] Phone number +1 (667) 213-1860 is `in-use` (voice and SMS) on a Full Twilio account with about $22.90 balance.
- [x] No SIDs, keys, personal emails or real phone numbers in tracked files or git history (grep and `git log -S`; gitleaks not installed). `.env` and `data/` are not tracked. Twilio recordings: 0, transcriptions: 0.
- [ ] No personal data, SIDs, or keys in the **video** and in the **pasted text** (not checked yet).
- [x] Video is on YouTube (https://youtu.be/L3DNg1bpo7c), **public** (oEmbed check 2026-12-24), under 3:00 (2:47), English or English subtitles, shows real call footage, no copyrighted music, no third-party trademarks.
- [ ] Architecture diagram attached (optional; from `docs/architecture.md`).
- [ ] Number tested from a different phone, and kept active until 16 Feb 2027, 17:00 PT.
- [ ] Text description pasted, with repo URL and video link.
- [ ] Track chosen (recommendation: Track 1, The Voice AI Agent).
- [ ] If needed: request the Twilio $25 promo no later than 22 Jan 2027, 12:00 PT.

## Notes for Bayu (Bahasa Indonesia)

Hal yang butuh keputusan atau tindakan:

1. **Kartu privasi `landing.ts:190`** sudah diganti: kini menyatakan kode Second Ear tidak merekam/menyimpan audio, sedangkan Twilio dan layanan AI memproses audio/teks. Pengaturan rekaman Twilio **sudah dicek 2026-12-24** (GET read-only via REST API): nomor +16672131860 tanpa recording, 0 Recordings, 0 Transcriptions di akun, TwiML tanpa `<Record>`/transcription. Klaim benar. Opsional: hapus TwiML App lama `earpiece-spike-coach` (URL trycloudflare usang) di Twilio Console.
2. **Kartu `landing.ts:192`** sudah diganti: tidak lagi menjanjikan disclosure otomatis, hanya menyebut Dana (bot AI), pelatih AI yang hanya terdengar olehmu, dan mode panggilan ke pihak nyata belum dirilis.
3. **Take baru untuk video.** Jangan pakai receipt `Q2ZQBF`: isinya fragmen email pribadi dan salah dengar ASR. Rekam ulang dengan data palsu. Daftar footage ada di `docs/video-script.md`.
4. **Track:** nama resmi Track 1 "The Voice AI Agent" dan Track 2 (persona/karakter fiksi). Rekomendasi: Track 1 (agen voice AI berbasis panggilan). Keputusan akhir milik Anda.
5. **Jadwal (https://twilio.devpost.com/rules):** submission 25 Jan 2027 17:00 PT (26 Jan 08:00 WIB); judging 4-16 Feb 2027 17:00 PT; pemenang 19 Feb 2027.
6. **Selesai:** link YouTube terisi (https://youtu.be/L3DNg1bpo7c, publik). (URL repo publik sudah terisi dan terverifikasi publik + MIT.)
7. **Nomor untuk juri:** pastikan aktif sampai 16 Feb 17:00 PT dan kuota harian cukup (juri bisa kena batas 25 panggilan/hari). Tes dari telepon lain belum dilakukan.
8. **Promo Twilio $25:** minta paling lambat 22 Jan 2027 12:00 PT (23 Jan 03:00 WIB) bila perlu; tidak ada pemenuhan 23 Des-4 Jan.
9. **Selesai (2026-12-24):** repo publik + lisensi MIT; commit pertama setelah 1 Des; tidak ada SID/key/email/nomor asli di file ter-track maupun riwayat git. Belum diperiksa: video dan teks yang di-paste.
10. **Angka latensi:** sampel kecil (1 sesi telepon + 1 sesi browser). Bila sempat, ukur lagi sebelum submit; angka di file ini harus diperbarui bila berubah.
