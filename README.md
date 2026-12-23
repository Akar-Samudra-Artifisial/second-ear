# Second Ear

[![CI](https://github.com/Akar-Samudra-Artifisial/second-ear/actions/workflows/ci.yml/badge.svg)](https://github.com/Akar-Samudra-Artifisial/second-ear/actions/workflows/ci.yml)

**A coach in your ear during hard phone calls.** You call a Twilio number, tell Second Ear what you
want, and it puts you on the call together with a whisper-only AI coach that **only you can hear**.

Built for the Twilio Voice AI Hackathon (Track 1).

**The problem.** Cancelling a subscription or asking for a refund by phone is designed to be hard:
retention agents offer discounts, a "pause", fees, "you have to come in person", or simply stall.
Most people give in or hang up without a confirmation number.

**The solution.** Second Ear keeps you in charge of the conversation and adds a second pair of ears:
a coach that names the tactic the moment it is used ("Retention discount. Decline politely."),
reminds you to get a confirmation number and the final billing date before you hang up, and
gives you a receipt of what was promised. The AI never talks to the other side for you.

Today the counterpart is a practice agent, "Dana from FlexFit Retention" (an LLM playing a
retention agent), so anyone can try it safely. Calling real businesses is not released yet (see
[Limitations](#limitations)).

## Try it

* **Web:** <https://second-ear.bayutrisnapati.my.id>, then press **Call from browser** (microphone needed,
  headphones recommended). No phone required, so it works from outside the US.
* **Phone:** call **+1 (667) 213-1860** (US number; international rates may apply).

Tell the intake what you want ("cancel my gym membership"), then hold your ground against Dana
from FlexFit Retention while the coach whispers tips only you hear. At the end you hear a 6-character
receipt code: open `https://second-ear.bayutrisnapati.my.id/r/<code>`.

The demo runs on a small daily budget. When it is used up the landing page shows "Demo capacity
reached for today" and calls get a polite notice; please try again the next day (UTC).

## How it works

1. **Intake.** Twilio answers with ConversationRelay, which asks for your goal and transcribes it
   (deterministic, no LLM). Browser callers get here through the Twilio Voice JS SDK.
2. **Conference.** You are dialled into a private Conference for your session. The server adds two
   AI legs with the Conference Participants API: Dana (the counterpart) and the coach. The coach
   leg joins with `coaching=true` and `callSidToCoach=<your call>`, so Twilio plays its audio to you
   only; Dana never hears it.
3. **Coaching.** After each of Dana's lines the coach decides whether to whisper (at most 8 words)
   and waits until you have stopped talking.
4. **Recap.** When Dana hangs up, the coach reads up to 3 outcome points and a 6-character receipt
   code; `/r/<code>` shows the receipt.

Full diagrams (components and a step-by-step sequence of one call) are in
[docs/architecture.md](docs/architecture.md). The component view:

```mermaid
flowchart LR
  subgraph Caller["Caller"]
    phone["Phone (PSTN)"]
    browser["Browser: landing page + Twilio Voice JS SDK"]
  end

  subgraph Twilio["Twilio"]
    number["Phone number (Programmable Voice)"]
    appBrowser["TwiML App: browser"]
    crIntake["ConversationRelay: intake"]
    conf["Conference se-sessionId"]
    appMock["TwiML App: mock"]
    appCoach["TwiML App: coach"]
    crMock["ConversationRelay: Dana"]
    crCoach["ConversationRelay: coach (coaching=true)"]
  end

  subgraph Server["Second Ear server (Node.js)"]
    web["Landing, GET /api/status, POST /api/token"]
    guard["Guards: limits, daily budget, Twilio balance, kill switch"]
    twiml["TwiML webhooks: /twiml/inbound, /twiml/browser, /twiml/after-intake, /twiml/mock, /twiml/coach"]
    status["Status callbacks: /status/conference, /status/call"]
    orch["Orchestrator: participants.create, end conference"]
    relays["Relay WebSockets: /relay/intake, /relay/mock, /relay/coach"]
    coach["Coach engine: ledger, LLM decision, scheduler"]
    receipt["Recap + ReceiptBuilder"]
  end

  subgraph AI["Anthropic"]
    haiku["Claude Haiku: Dana + coach"]
    sonnet["Claude Sonnet: optional receipt summary"]
  end

  subgraph Storage["Storage (data volume)"]
    receipts["Receipt JSON files, purged after 7 days"]
    budget["budget.json"]
  end

  browser -->|"Turnstile + token request"| web
  web --> guard
  browser -->|"WebRTC call with access token"| appBrowser
  phone --> number
  number -->|"webhook"| twiml
  appBrowser -->|"webhook"| twiml
  twiml --> guard
  twiml -->|"Connect"| crIntake
  crIntake <-->|"WebSocket: goal"| relays
  twiml -->|"Dial"| conf
  conf -->|"participant-join"| status
  status --> orch
  orch -->|"REST participants.create"| appMock
  orch -->|"REST participants.create"| appCoach
  appMock --> crMock
  appCoach --> crCoach
  crMock --- conf
  crCoach -.->|"whisper to caller only"| conf
  crMock <-->|"WebSocket"| relays
  crCoach <-->|"WebSocket"| relays
  relays --> coach
  relays --> haiku
  coach --> haiku
  relays --> receipt
  receipt --> sonnet
  receipt --> receipts
  guard --> budget
  browser -->|"GET /r/code"| receipts
```

* The coach leg hears every party mixed together, so its speech-to-text is ignored; it is a
  TTS-only whisper channel. With the practice counterpart the server already knows Dana's words (it
  generates them) and the caller's words (the Dana leg's transcription), so whispers are chosen
  from that labelled text.
* Dana answers with Claude (`LLM_MODEL`, default `claude-haiku-5-5`) and a scripted fallback. If
  the LLM has not answered 4 s after you finished (`MOCK_REPLY_DEADLINE_MS`), Dana says a short
  filler line; after 7.5 s (`MOCK_REPLY_GIVE_UP_MS`) the request is aborted and a scripted line is
  used, so there is no long silence. Each turn logs its latency and source (no transcript).

## Twilio products used

| Product | What Second Ear uses it for | Code |
| --- | --- | --- |
| Programmable Voice phone number | Inbound demo line; Voice URL and Status Callback set by `pnpm setup-twilio --number` | `scripts/setup-twilio.ts` |
| TwiML (`<Connect>`, `<Dial><Conference>`, `<Say>`) | Intake, joining the conference, polite refusals | `src/twilio/twiml.ts` |
| ConversationRelay | Speech-to-text + text-to-speech over WebSocket for the intake, Dana and the coach | `src/relay/` |
| Conference + Participants API (`coaching`, `callSidToCoach`) | One conference per session; AI legs added via REST; whisper-only coach leg; conference completed via REST | `src/twilio/orchestrator.ts` |
| TwiML Apps | `second-ear-mock`, `second-ear-coach` (AI legs dialled as `app:AP…`) and `second-ear-browser` (browser button) | `scripts/setup-twilio.ts` |
| Voice JavaScript SDK (`@twilio/voice-sdk` 2.19.0) | "Call from browser", served from `node_modules` (no CDN) | `src/web/public/app.js` |
| Access Tokens (API key + Voice grant) | 10-minute, outgoing-only token with a single-use identity | `src/web/browser.ts` |
| Status callbacks | Conference join/leave drives the orchestrator; call status frees slots | `src/server.ts` |
| Calls API | Hanging up stray legs and stuck intakes; `pnpm call-me` outbound call | `src/twilio/orchestrator.ts`, `scripts/call-me.ts` |
| Balance API | Refuse new calls when the account balance gets low | `src/server.ts`, `src/guard/balance.ts` |
| Request validation (`X-Twilio-Signature`) | Every webhook and relay WebSocket | `src/twilio/verify.ts` |

## Cost per call

Estimates used by the budget guard (`src/guard/budget.ts`), per started minute of a whole session
(all legs): **phone ≈ $0.154/min** (number + 2 ConversationRelay legs + conference legs) and
**browser ≈ $0.14/min** (Client + 2 ConversationRelay legs + app connect). A cost is recorded when
a session ends: started minutes × rate. Examples at these rates:

| Call | Phone | Browser |
| --- | --- | --- |
| 3 minutes | ≈ $0.46 | ≈ $0.42 |
| 6 minutes (hard cap) | ≈ $0.92 | ≈ $0.84 |

With the default `DAILY_BUDGET_USD=2` that is roughly 13 phone minutes or 14 browser minutes a
day. The rates are estimates set in config (`COST_PER_MIN_PSTN_USD`, `COST_PER_MIN_BROWSER_USD`),
not read from Twilio billing; international caller charges and Anthropic API usage are **not**
included in the budget.

## Limitations

* **Practice only.** The counterpart is always Dana, the LLM practice agent. Calling a real
  business ("real mode", with a spoken AI disclosure to the other side first) is designed but not
  released: the orchestrator currently falls back to Dana for every session.
* **Coaching relies on known text.** Because the coach leg hears mixed audio, coaching uses the
  text the server already has (Dana's lines and the caller's transcription). Coaching a live
  human counterpart would need per-party transcription first.
* **One scenario.** The playbook covers cancelling a subscription / asking for a refund
  (`src/playbooks/cancel-subscription.ts`), in English and Indonesian.
* **Small demo capacity.** 6 minutes per call, a $2/day budget and per-caller quotas; when the
  budget is used up calls get a polite notice until 00:00 UTC.
* **Latency.** Dana's replies depend on the LLM; slow turns get a filler line, and a turn that
  takes longer than 7.5 s falls back to a scripted line. Whispers come after Dana's line, not
  mid-sentence. Measured on production, small sample (one phone call and one browser call,
  Dec 2026):
  * Dana's reply: median ≈ 1.03 s (max 1.67 s, 8 turns);
  * coach: median ≈ 1.13 s (max 1.18 s, 7 LLM turns; 2 checklist turns ≈ 1 ms);
  * whispers delivered: phone 8 of 9 turns, browser 5 of 8 (after the scheduler fix; 1 of 7
    before).
* **In-memory sessions.** Live sessions are kept in memory in a single process; a restart drops
  calls in progress (receipts and the budget counter are files and survive).

### How the coach decides (`src/coach/`)

* **What** (`engine.ts`): for every counterpart line, the fact ledger (`ledger.ts`) is updated by
  regex (confirmation number, final billing date, written confirmation, agent name, tactics used).
  Facts are read per sentence and only from non-negated ones ("can't be cancelled by phone",
  "nomor konfirmasi hanya bisa di cabang", "belum …" do not count). The call counts as cancelled
  only once a confirmation number was extracted from the agent's words; a written confirmation
  only from an affirmative promise to send it ("saya kirim ke email Anda"), not from a condition
  or an obligation put on the caller. Then:
  1. *Closing* (a non-negated goodbye / "anything else I can help with" / "it's cancelled"
     sentence, or a confirmation number given just now — "ada lagi yang bisa saya tawarkan?" is
     not one): deterministic **closing checklist**, priority 1 — "Sebelum tutup, minta nomor
     konfirmasi dan tagihan terakhir.", "Belum dibatalkan. …" when nothing even claims a
     cancellation, or "Semua lengkap, boleh tutup." once. No LLM call.
  2. Otherwise Claude (`COACH_MODEL`, default `claude-haiku-5-5`, thinking off) gets the playbook
     system prompt (cached), the caller's goal from intake, the ledger and the last 12 labelled
     turns, and must call the `coach_decision` tool:
     `{action: whisper|silent, text, priority 1-3, tactic, ledgerUpdates[]}`. The output is
     validated (bad output = error); Default is silent. The whole whisper (label + tip) is at
     most 8 words: the tip (asked for <= 6 words) is cut only at a sentence/clause boundary; with
     no clean cut the short playbook tip of that tactic is used instead.
     `ledgerUpdates` are kept only when the value occurs in the agent's latest line (never
     `cancelled`). Priority 1 is kept only for figures, sensitive-data requests or a caller
     commitment ("oke deh, saya ambil"), otherwise lowered to 2. A tip that looks like the
     wrong language (more stopwords of the other language) is treated as an LLM error.
  * Prompt caching: tool schema + system prompt are ~1.36k tokens (measured with
    `countTokens` / `usage`), above the 512-token minimum of Claude Haiku 5.5, so the prefix is
    cached (2nd call: `cache_read_input_tokens` 1358). Models with a higher minimum (e.g. Haiku
    4.5: 4096) would silently not cache it; the prompt is not padded for that.
  3. LLM missing, error or > 2.5 s: the playbook keyword rules, without the generic "stay firm"
     nag and silent once the cancellation was processed.
* **Tactic labels**: a retention tactic seen for the first time (discount, pause, in-person only,
  fee, stalling, guilt, asking why) is named once with a 2-word label in front of the tip:
  "Diskon retensi. Tidak, terima kasih." / "Retention discount. Decline politely." (≤ 8 words).
* **The caller's own words** (`observeCallerLine`): an explicit acceptance of an offer ("saya
  terima", "boleh, saya ambil", "oke diskonnya", "mau coba diskon"; "I'll take", "I accept",
  "okay, the discount") sets `ledger.outcome = "accepted-offer"` + the offer. From then on the
  coach does not push the cancellation (LLM goal rewritten, "cancel" tips dropped, keyword
  fallback silent): one light ack ("Oke. Pastikan detail penawarannya."), and at closing the
  offer checklist — regular price after the promo, promo end date, offer reference number (a code
  given now is an offer reference, not a cancellation). An ambiguous reply to an offer ("Boleh?",
  "Dicoba dulu.") is not an acceptance: one "Masih mau batal? Tegaskan." nudge per call. "Tidak
  jadi, saya tetap mau batal" clears the acceptance and the cancel flow resumes.
* **When** (`scheduler.ts`): only after the counterpart's line was spoken (the LLM call overlaps
  its TTS), never for the greeting, at most one per counterpart turn; held while the caller talks
  (until a 700 ms pause), dropped when stale (> 6 s or the counterpart spoke again); 8 s cooldown
  between whispers unless priority 1. "Caller talks" is known from the mock leg's `interrupt` and
  final `prompt` messages (no partial prompts); any `prompt`, even empty, ends it, and it is
  released after 4 s without one. Dana's goodbye ends the relay only after a pending closing
  whisper was spoken (≈350 ms/word), at most 8 s later than usual.
* Whispers are sent with `interruptible:false` and the coach relay uses `interruptible="none"`
  so conference audio cannot cut them off.
* Session end is decided server-side: when the caller or the counterpart leaves, the conference is
  completed via REST. A server backstop and Twilio `timeLimit` cap every leg.
* Languages: callers with a `+62` caller ID get Indonesian (`id-ID`), everyone else English
  (`en-US`). Every spoken string lives per language in the playbook; LLM prompts end with
  "Reply in <language>". Override with `FORCE_LANGUAGE`.

```
src/
  server.ts              Express routes + WebSocket routing, purge timer, balance check
  config.ts  log.ts      env, voices per role/language, phone masking
  twilio/                verify (signature), twiml (pure builders), orchestrator, status
  relay/                 intake, mock (Dana), coach (whisper hub), protocol helpers
  session/               in-memory store (leg claims, relay tokens), types, handoff parsing, caller identity
  playbooks/             swappable scenarios (cancel-subscription): lines, tactics, checklist, whisper policy
  coach/                 engine (LLM decision + fallback), ledger (facts), scheduler (timing)
  receipt/               builder (receipt + optional LLM summary), recap (spoken), page (/r/:code), store (JSON files)
  guard/                 limits (quotas, kill switch), budget (daily spend), balance (Twilio balance), counters
  web/                   landing page, browser token + Turnstile, theme, public/app.js (browser call UI)
  llm/anthropic.ts       Claude for Dana, the coach and the receipt summary
docs/
  architecture.md        component + sequence diagrams, guardrails, security
scripts/
  setup-twilio.ts        create/update the 2 TwiML Apps (+ --number to set the Voice URL)
  simulate.ts            full local run of the relay protocol, no Twilio needed (--replay: coach only)
  coach-replay.ts        replay scenarios for the coach
  call-me.ts             have Twilio call your phone into the same flow (--dry-run, --help)
```

### Recap + receipt link (`src/receipt/`)

No SMS. When Dana's leg ends, the coach leg (still connected to the caller only) speaks a short
recap, then the conference is closed (at most 25 s after Dana left; if the caller hangs up first,
the call just ends):

* at most 3 outcome points: *cancelled* → confirmation number (spelled out), final bill, written
  confirmation / agent; *offer accepted* → which offer, promo end + price afterwards, reference
  number; otherwise "no cancellation was confirmed" + the tactics used;
* a 6-character receipt code, spelled character by character and said twice, e.g.
  "K, 7, M, 4, Q, 2", plus where to open it: `https://<host>/r/K7M4Q2`.

`ReceiptBuilder` (`builder.ts`) is deterministic: outcome, commitments, tactic labels and the
timeline come from the coach ledger and the session transcript (relative timestamps). Anti-
hallucination: a commitment is only listed when its value literally occurs in Dana's words (the
same rule as the ledger), with the quoted sentence and the second it was said. An optional summary
by `RECEIPT_MODEL` (default `claude-sonnet-5-5`, JSON-schema output, 12 s timeout) is added in the
background after the recap; summaries with numbers that were never said, and LLM commitments not
found verbatim in Dana's words, are rejected and the deterministic text stays.

The receipt page `/r/:code` (`page.ts`) is server-rendered HTML in the session language: outcome,
commitments + deadlines + numbers, transcript timeline with whispers and tactic tags, and a demo
disclaimer. It never shows a phone number (not even masked), a CallSid or a session id. Every value
is HTML-escaped and a strict CSP is sent. Codes use an alphabet without 0/O/1/I/L (31^6 codes);
unknown, malformed and expired codes get the same 404; requests are rate limited per IP (20/min).
Receipts are JSON files in `RECEIPT_DIR` (container: `/app/data/receipts`), survive restarts and
are purged after 7 days (`SESSION_TTL_DAYS`).

## Run locally (no Twilio, no cost)

```bash
pnpm install
pnpm typecheck && pnpm test
pnpm simulate                      # English caller, scripted fallback
pnpm simulate --caller +6281234567 # Indonesian caller
ANTHROPIC_API_KEY=... pnpm simulate  # mock counterpart + coach powered by Claude

# Offline coach replay: scripted transcripts -> coach decisions, no server, no Twilio
pnpm simulate --replay --stub                     # keyword coach, deterministic, no key
ANTHROPIC_API_KEY=... pnpm simulate --replay      # LLM coach; prints latency median/max
pnpm simulate --replay --scenario uji3,noconfirm  # subset (uji3, fee, concede, accept, hesitate, noconfirm, en-discount)
```

Each replay turn prints Dana's line, the coach decision (whisper/silent, priority, tactic,
source `llm`/`fallback`/`checklist`, latency) and whether the scheduler delivered it, then checks
the scenario's expectations (PASS/FAIL). Every delivered whisper must be <= 8 words; the run
ends with the word-count distribution and the LLM latency median/max. After each scenario the
replay builds the receipt (with the `RECEIPT_MODEL` summary when a key is set), prints the spoken
recap and the local `/r/<code>` URL, and checks that the page returns 200 with the expected outcome
and commitments; a wrong code must return 404.

Curl the TwiML routes:

```bash
SKIP_SIGNATURE=1 pnpm start   # port 3100
curl -s -X POST localhost:3100/twiml/inbound -d CallSid=CA1 -d From=+15550001
```

## Real phone test

Each test uses Twilio credit (inbound minutes + 2 AI legs + ConversationRelay). Keep calls short.

1. `cp .env.example .env` and fill the non-secret values.
2. Start the tunnel: `pnpm tunnel` → copy the `*.trycloudflare.com` host into `PUBLIC_HOST`.
3. Start the server with secrets injected at run time:
   ```bash
   TWILIO_AUTH_TOKEN="$(secret get '<twilio auth token item>')" \
   ANTHROPIC_API_KEY="$(secret get '<anthropic key item>')" pnpm start
   ```
4. Create the TwiML Apps (writes to your Twilio account, no calls):
   `TWILIO_AUTH_TOKEN=... pnpm setup-twilio` → copy `TWIML_APP_MOCK_SID` and
   `TWIML_APP_COACH_SID` into `.env`, restart the server.
5. Point the number at Second Ear: `TWILIO_AUTH_TOKEN=... pnpm setup-twilio --number`
   (also sets the number's Status Callback to `/status/call` so a caller who hangs up during
   intake frees their slot at once; the previous URLs are printed so you can restore them).
6. Call the Twilio number. Expected: intake greeting → say your goal → "Connecting you now" →
   Dana answers → after each Dana line a short whisper that only you hear.
7. Watch the server log: `after-intake body` (HandoffData), `participant-join`, opponent/coach legs.

If the tunnel host changes, repeat steps 2, 4 and 5.

### Let Twilio call you (`pnpm call-me`)

If you cannot call the US number, Twilio can dial your phone instead and run the same flow
(the call is billed to the Twilio account):

```bash
pnpm call-me --dry-run                        # print the plan, no call
TWILIO_AUTH_TOKEN="$(secret get '<twilio auth token item>')" \
  pnpm call-me [--to +62...] [--lang id-ID|en-US]   # default: HP_USER, id-ID
```

The TwiML URL is `/twiml/inbound?direction=outbound-callme&lang=...`. The server treats the dialled
number (`To`) as the caller only when Twilio's signed `Direction` is `outbound-api` *and* that
marker is present, so public inbound callers cannot override identity or language. Limits, the
kill switch and the time limit apply as usual. Optional `SEND_DIGITS_USER` (e.g. `wwwwww0`) passes
a carrier anti-spam IVR.

### Debugging what each leg hears (`LOG_TRANSCRIPT=1`)

Off by default because it logs caller speech (PII). When set, the server logs every
ConversationRelay `prompt` as `[mock <session>] heard: …` / `[coach <session>] heard: …` (the coach
leg hears the mixed conference audio), plus `interrupt` events with `utteranceUntilInterrupt`.
Use it to tell whether Dana reacts to a coach whisper leaking into the conference or to the caller
repeating it. Skipped whispers are always logged with their reason (`whisper skipped: …`).

The rule-based coach sends at most one whisper per Dana turn, drops a whisper once Dana has
spoken again, does not repeat the same tip within 3 Dana turns, and stops the generic
"ask for a confirmation number" tip once the number was given or Dana says goodbye.

For a permanent server deployment (rootless podman + nginx + Cloudflare), see [deploy/README.md](deploy/README.md).

## Responsible use

* **No third party is called today.** Every session uses Dana, the practice agent; real mode is
  not released. Its design requires that the business hears a spoken disclosure that an AI
  assistant is helping the caller *before* joining; that TwiML exists (`realOpponentTwiml`), but
  it is not wired into any live call yet.
* The AI never speaks to the counterpart on your behalf; it only whispers to you. You make every
  decision.
* Guardrails (all configurable, see `.env.example`):
  * max 6 minutes per call (`MAX_CALL_MINUTES`, enforced by Twilio `timeLimit` plus a server backstop);
  * 3 calls per caller ID per day (`MAX_CALLS_PER_DAY`); hidden/anonymous/unknown caller IDs share
    one bucket and get a polite "please call with caller ID shown" message when it is used up;
  * 25 calls per day in total (`MAX_TOTAL_CALLS_PER_DAY`) and 2 simultaneous sessions
    (`MAX_CONCURRENT`); extra callers hear a "lines are busy" message;
  * a kill switch checked on every call: `SECOND_EAR_DISABLED=1` or `touch .second-ear-disabled`;
  * a daily cost budget (`DAILY_BUDGET_USD`, default $2): each ended session adds started minutes ×
    an estimated rate (`COST_PER_MIN_PSTN_USD` 0.154, `COST_PER_MIN_BROWSER_USD` 0.14), and a new
    call is only admitted if spend plus a 3-minute reserve per running session still fits. Browser
    calls may use at most `BROWSER_BUDGET_USD` (default $1.20) of it, so the phone line stays open
    when browser demos run out. The counter is a JSON file (`BUDGET_FILE`, atomic writes) so
    restarts do not reset it;
  * a Twilio balance check every 10 minutes: below `MIN_BALANCE_USD` (default 3) new calls are
    refused automatically (`BALANCE_CHECK=0` turns it off);
  * browser calls: `POST /api/token` is rate limited per IP (5 per 10 min), checks the same guards
    (429 with a polite message when full), and issues a 10-minute, outgoing-only Voice token with a
    random identity that can start exactly one call. One IP (IPv6: one /64) gets at most
    `BROWSER_TOKENS_PER_IP_PER_DAY` (default 4) tokens per day, and all browser callers share one
    daily bucket (`MAX_BROWSER_CALLS_PER_DAY`, default 15). Cloudflare Turnstile
    (`TURNSTILE_SITE_KEY` + `TURNSTILE_SECRET`) is required in production; without it browser
    calling stays off unless `ALLOW_BROWSER_WITHOUT_TURNSTILE=1`. Without `TWILIO_API_KEY_SID`,
    `TWILIO_API_KEY_SECRET` and `TWIML_APP_BROWSER_SID` the feature is off and the button hidden.
* Twilio signature validation on every webhook. ConversationRelay WebSockets accept a valid
  `X-Twilio-Signature`, or otherwise a single-use token (one route, expires after 10 minutes) that
  only appears in our own TwiML;
  payload size and concurrent sockets are capped. `SKIP_SIGNATURE=1` is for local testing only
  and is ignored when `NODE_ENV=production`.
* AI legs (`app:AP…`) are matched to sessions deterministically: each role is dialled under a
  lock until its webhook claims it. If a leg times out, its webhook is quarantined when it does
  arrive late (refused, CallSid retired) and the role lock stays closed for a 10 s cooldown, so a
  late leg cannot be claimed by another caller's session. This is covered by tests for the race
  we know about; it is not a formal guarantee.
* No billed dead air: if the counterpart leg's webhook does not arrive within 5 s the leg is hung
  up and the session ends; the coach is retried once, then the session ends. A REST call that
  hangs is abandoned after 15 s (any leg it creates later is hung up). Sessions that never reach
  the conference stop counting against `MAX_CONCURRENT` after 90 s.
* Phone numbers are masked in logs (`***1322`); the caller's spoken goal is never logged; ended
  sessions and receipts are purged after 7 days (`SESSION_TTL_DAYS`). Receipts contain no phone
  number or call id. Secrets are injected at run time and never
  written to disk.
* Do not use Second Ear to deceive, harass, or record people without consent where the law
  requires it.

## Status

Working and deployed at <https://second-ear.bayutrisnapati.my.id>:

* phone and browser calling into the same flow (intake → private conference → practice agent →
  whisper-only coach);
* an LLM coach with tactic labels and a closing checklist, tuned offline with
  `pnpm simulate --replay`;
* a spoken recap and a receipt page `/r/<code>` (no SMS);
* a public landing page with live availability (`GET /api/status` → `{open, browser}`) and the
  cost and abuse guards above.

Not built yet: coaching a live human counterpart from per-party transcription, and real mode
(dialling a business, with the spoken disclosure first).

## License

MIT
