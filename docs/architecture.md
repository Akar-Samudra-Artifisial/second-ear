# Second Ear architecture

Second Ear puts a caller and a practice counterpart ("Dana from FlexFit Retention", an LLM) in a
Twilio Conference and adds a third, whisper-only leg: a coach that only the caller can hear.
Everything runs in one Node.js process (Express + `ws`) behind nginx/Cloudflare.

## Components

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

## One call, step by step

```mermaid
sequenceDiagram
  autonumber
  actor C as Caller
  participant T as Twilio
  participant S as Second Ear server
  participant A as Anthropic
  C->>T: Call the number, or press Call from browser
  T->>S: POST /twiml/inbound or /twiml/browser (signed)
  S->>S: Check kill switch, quotas, budget, balance
  S-->>T: TwiML Connect ConversationRelay /relay/intake
  T->>S: WebSocket /relay/intake
  C->>T: "I want to cancel my gym membership"
  S-->>T: end session with handoffData (goal)
  T->>S: POST /twiml/after-intake
  S-->>T: TwiML Dial Conference se-sessionId
  T->>S: POST /status/conference (participant-join, caller)
  S->>T: REST participants.create via TwiML App mock
  S->>T: REST participants.create via TwiML App coach (coaching=true, callSidToCoach=caller)
  T->>S: POST /twiml/mock and /twiml/coach, then WebSockets /relay/mock and /relay/coach
  loop Every turn
    C->>T: Caller speaks (transcribed on the Dana leg)
    T->>S: prompt
    S->>A: Dana reply (filler line after 4 s, scripted line after 7.5 s)
    S-->>T: Dana text, spoken by TTS into the conference
    S->>A: Coach decision for Dana's line (fallback rules after 2.5 s)
    S-->>T: Whisper text on the coach leg
    T-->>C: Whisper, heard only by the caller
  end
  S->>S: Dana leaves: build receipt, store JSON
  S-->>T: Recap and receipt code on the coach leg (at most 25 s)
  S->>T: REST conference update status=completed
  C->>S: GET /r/code (receipt page)
```

## How the pieces fit

* **Entry.** `POST /twiml/inbound` (phone, `src/server.ts`) and `POST /twiml/browser` (TwiML App of
  the browser button) run the same guards and start the intake. The browser first asks
  `POST /api/token` (`src/web/landing.ts`) for a 10-minute, outgoing-only Voice access token with a
  random single-use identity (`src/web/browser.ts`).
* **Intake** (`src/relay/intake.ts`). ConversationRelay greets the caller and transcribes the
  answer; the first real utterance becomes the goal (deterministic, no LLM). The relay ends with
  `handoffData`, and `/twiml/after-intake` dials the caller into the per-session Conference.
* **Orchestrator** (`src/twilio/orchestrator.ts`). On the caller's `participant-join` it adds two
  AI legs with the Conference Participants REST API, each through its own TwiML App: the mock
  counterpart and the coach (`coaching: true`, `callSidToCoach` = the caller). Each role is dialled
  under a per-session lock until its webhook claims it. A leg whose webhook does not arrive in 5 s
  is hung up; a webhook that still arrives later is quarantined and the role lock stays closed for
  a 10 s cooldown, so a late leg cannot be claimed by another session. A `participants.create`
  request that hangs is abandoned after 15 s.
* **Dana** (`src/relay/mock.ts`). Replies come from Claude (`LLM_MODEL`, default
  `claude-haiku-5-5`) with a scripted fallback. If the LLM has not answered 4 s after the caller
  finished (`MOCK_REPLY_DEADLINE_MS`), Dana says a short filler line; after 7.5 s
  (`MOCK_REPLY_GIVE_UP_MS`) the request is aborted and a scripted line is used. Every turn logs its
  latency and source.
* **Coach** (`src/relay/coach.ts`, `src/coach/`). The coach leg hears the mixed conference, so its
  speech-to-text is ignored; the server already has the labelled text (Dana's lines it generated,
  the caller's lines from the Dana leg). A fact ledger, a closing checklist, Claude
  (`COACH_MODEL`) with a tool-shaped answer and keyword fallback rules choose a whisper of at most
  8 words; a scheduler decides when it can be spoken without talking over the caller.
* **Recap and receipt** (`src/receipt/`). When Dana leaves, the coach leg speaks up to 3 outcome
  points and a 6-character receipt code; the conference is closed at most 25 s later. The receipt
  is built deterministically from the ledger and transcript; an optional Claude Sonnet summary is
  rejected if it mentions numbers that were never said. `/r/:code` renders it.

## Guardrails

| Guard | Default | Where |
| --- | --- | --- |
| Max call length (Twilio `timeLimit` + server backstop) | 6 min | `MAX_CALL_MINUTES`, `src/guard/limits.ts` |
| Calls per caller ID per UTC day | 3 | `MAX_CALLS_PER_DAY` |
| Calls per UTC day, all callers | 25 | `MAX_TOTAL_CALLS_PER_DAY` |
| Simultaneous sessions | 2 | `MAX_CONCURRENT` |
| Browser calls per UTC day, all browsers | 15 | `MAX_BROWSER_CALLS_PER_DAY` |
| Browser tokens per IP (IPv6: per /64) per UTC day | 4 | `BROWSER_TOKENS_PER_IP_PER_DAY` |
| `POST /api/token` rate limit per IP | 5 per 10 min | `src/web/landing.ts` |
| Estimated daily spend, all channels | $2.00 | `DAILY_BUDGET_USD`, `src/guard/budget.ts` |
| Share of the daily spend for browser calls | $1.20 | `BROWSER_BUDGET_USD` |
| Twilio balance floor (checked every 10 min) | $3 | `MIN_BALANCE_USD`, `src/guard/balance.ts` |
| Call that never reaches the conference | hung up after 90 s | `INTAKE_MAX_SECONDS` |
| Kill switch, read on every call | off | `SECOND_EAR_DISABLED=1` or file `.second-ear-disabled` |
| Receipt page rate limit per IP | 20 per min | `src/receipt/page.ts` |

## Security

* **Twilio request signatures** (`X-Twilio-Signature`) are validated on every webhook
  (`src/twilio/verify.ts`). Relay WebSockets accept a valid signature or a single-use token that
  only appears in our own TwiML and expires after 10 minutes; payload size and the number of open
  sockets are capped. `SKIP_SIGNATURE=1` is ignored when `NODE_ENV=production`.
* **Cloudflare Turnstile** protects `POST /api/token`; in production browser calling stays off
  without it unless `ALLOW_BROWSER_WITHOUT_TURNSTILE=1` is set explicitly.
* **Strict CSP** on the landing page and the receipt page (no inline scripts; the receipt page
  loads no scripts at all). The Voice JS SDK is served from `node_modules`, not a CDN. Every
  receipt value is HTML-escaped; receipts never contain a phone number, CallSid or session id.
* **Secrets** (Twilio auth token, Twilio API key secret, Anthropic key) are podman secrets injected
  at run time, never written to the image or the repo (`deploy/README.md`).
* **Privacy.** Phone numbers are masked in logs, the spoken goal is not logged, and sessions and
  receipts are purged after 7 days (`SESSION_TTL_DAYS`).
