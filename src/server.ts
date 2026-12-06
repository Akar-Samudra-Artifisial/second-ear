import http from "node:http";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import express, { type Request, type Response } from "express";
import { WebSocketServer, type WebSocket } from "ws";
import { forcedLanguage, optionalEnv, PORT, resolveHost, twilioAccountClient, twilioClient, voiceFor } from "./config.js";
import { BalanceWatch, balanceFailClosedFromEnv, minBalanceFromEnv } from "./guard/balance.js";
import { budgetFile, budgetFromEnv, DailyBudget, type CallChannel } from "./guard/budget.js";
import { DayCounters, limitsFile } from "./guard/counters.js";
import {
  CallLimiter,
  isBrowserCaller,
  killSwitchActive,
  limitsFromEnv,
  REJECT_MESSAGES,
  timeLimitSeconds,
  type AdmitResult,
  type LimitsConfig,
  type RejectReason,
} from "./guard/limits.js";
import {
  BrowserIdentities,
  browserConfigFromEnv,
  turnstileEnvWarning,
  turnstileFromEnv,
  turnstileRequired,
  turnstileVerifier,
  type BrowserConfig,
  type TurnstileVerifier,
} from "./web/browser.js";
import { webRouter } from "./web/landing.js";
import type { CoachLlm } from "./coach/engine.js";
import { createCoachLlm, createLlmClient, createReceiptLlm, type LlmClient } from "./llm/anthropic.js";
import type { ReceiptLlm } from "./receipt/builder.js";
import { receiptRouter } from "./receipt/page.js";
import { RecapService, type RecapResult } from "./receipt/recap.js";
import { ReceiptStore, receiptDir } from "./receipt/store.js";
import { describeBody, maskBody, maskPhone } from "./log.js";
import { DEFAULT_PLAYBOOK_ID, playbookStrings } from "./playbooks/index.js";
import { CoachHub, handleCoach } from "./relay/coach.js";
import { handleIntake } from "./relay/intake.js";
import { handleMock } from "./relay/mock.js";
import { parseHandoff } from "./session/handoff.js";
import { DEFAULT_SESSION_TTL_MS, SessionStore, type RelayRoute } from "./session/store.js";
import { resolveCallerContext } from "./session/caller.js";
import { conferenceNameFor, languageForCaller, type Language, type SessionMode } from "./session/types.js";
import { Orchestrator, type ConferenceApi } from "./twilio/orchestrator.js";
import { handleConferenceStatus } from "./twilio/status.js";
import {
  coachTwiml,
  conferenceJoinTwiml,
  hangupTwiml,
  inboundTwiml,
  mockOpponentTwiml,
  realOpponentTwiml,
  rejectTwiml,
} from "./twilio/twiml.js";
import { checkWsSignature, signatureCheckDisabled, signatureModeWarning, verifyTwilio } from "./twilio/verify.js";

export interface ServerDeps {
  store?: SessionStore;
  limits?: LimitsConfig;
  llm?: LlmClient;
  /** Coach decision LLM; default from ANTHROPIC_API_KEY, `null` = keyword rules only. */
  coachLlm?: CoachLlm | null;
  api?: () => ConferenceApi;
  /** Defaults to env SECOND_EAR_DISABLED / flag file, read per call. */
  killSwitch?: () => boolean;
  /** Role-lock wait for TwiML App webhooks (default 5 s). */
  legClaimTimeoutMs?: number;
  /** Deadline for participants.create (default 15 s). */
  createTimeoutMs?: number;
  /** Receipt files (default RECEIPT_DIR or ./data/receipts). */
  receipts?: ReceiptStore;
  /** Receipt summary LLM; default from ANTHROPIC_API_KEY, `null` = deterministic summary only. */
  receiptLlm?: ReceiptLlm | null;
  /** Daily cost budget (default DAILY_BUDGET_USD, counter file BUDGET_FILE or ./data/budget.json). */
  budget?: DailyBudget;
  /** Automatic kill switch from the Twilio balance watch (default: never low). */
  balanceLow?: () => boolean;
  /** Browser calling config (default from env; undefined = feature off). */
  browser?: () => BrowserConfig | undefined;
  /** Turnstile server-side check (default from TURNSTILE_SITE_KEY/TURNSTILE_SECRET; off when unset). */
  turnstile?: { siteKey: string; verify: TurnstileVerifier };
  /** Browser calling only with Turnstile (default: NODE_ENV=production unless ALLOW_BROWSER_WITHOUT_TURNSTILE=1). */
  requireTurnstile?: boolean;
  /** Call limiter counters (default: LIMITS_FILE or ./data/limits.json; LIMITS_FILE=off = memory only). */
  limitCounters?: DayCounters;
  /** A call still not in the conference this long after it started is hung up (default INTAKE_MAX_SECONDS, 90 s). */
  intakeMaxMs?: number;
}

/** INTAKE_MAX_SECONDS (default 90): backstop for calls that never reach the conference. */
function intakeMaxMsFromEnv(): number {
  const sec = Number(optionalEnv("INTAKE_MAX_SECONDS"));
  return Number.isFinite(sec) && sec >= 10 ? sec * 1000 : 90_000;
}

/** Final CallStatus values of the caller's own call (number's Status Callback URL). */
const TERMINAL_CALL_STATUSES = new Set(["completed", "canceled", "failed", "busy", "no-answer"]);

/** WebSocket limits: CR messages are small JSON; 3 sockets per live session at most. */
const WS_MAX_PAYLOAD_BYTES = 64 * 1024;
const PURGE_INTERVAL_MS = 60 * 60 * 1000;

function sessionTtlMs(): number {
  const days = Number(optionalEnv("SESSION_TTL_DAYS"));
  return Number.isFinite(days) && days > 0 ? days * 24 * 60 * 60 * 1000 : DEFAULT_SESSION_TTL_MS;
}

type Body = Record<string, string | undefined>;

/** Comma-separated caller IDs allowed to use real mode (M2). Everyone else gets the demo. */
function modeForCaller(caller: string): SessionMode {
  const allow = (optionalEnv("REAL_MODE_ALLOWLIST") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return allow.includes(caller) ? "real" : "demo";
}

export function buildServer(deps: ServerDeps = {}): {
  server: http.Server;
  store: SessionStore;
  hub: CoachHub;
  receipts: ReceiptStore;
  recap: RecapService;
  /** Receipt code + recap text of the last recap per session id (local scripts/tests only). */
  recaps: Map<string, RecapResult>;
  /** Record running sessions in the budget (estimated until now) and flush counter files (SIGTERM). */
  shutdown: () => Promise<void>;
} {
  const store = deps.store ?? new SessionStore();
  const limits = deps.limits ?? limitsFromEnv();
  const killSwitch = deps.killSwitch ?? (() => killSwitchActive());
  const balanceLow = deps.balanceLow ?? (() => false);
  const limitCounters = deps.limitCounters ?? new DayCounters(limitsFile());
  const limiter = new CallLimiter(limits, Date.now, () => killSwitch() || balanceLow(), limitCounters);
  const budget = deps.budget ?? new DailyBudget(budgetFile(), budgetFromEnv());
  const intakeMaxMs = deps.intakeMaxMs ?? intakeMaxMsFromEnv();
  /** Backstop timers of calls that have not reached the conference yet, per session id. */
  const intakeTimers = new Map<string, NodeJS.Timeout>();
  const llm = deps.llm ?? createLlmClient();
  // null = coach without LLM (keyword rules only), e.g. in tests.
  const coachLlm = deps.coachLlm === null ? undefined : (deps.coachLlm ?? createCoachLlm());
  const hub = new CoachHub(store);
  const timeLimitSec = timeLimitSeconds(limits);
  // A session counts as running until it ends, or for at most intake + call time (stale guard).
  const activeWindowMs = (timeLimitSec + 180) * 1000;
  const maxWsConnections = limits.maxConcurrent * 3 + 4;

  // Cost guard: every ended session adds (started minutes × channel rate); the duration is capped
  // at the stale window because Twilio's timeLimit ends the legs by then anyway.
  store.onEnd((session) => {
    const timer = intakeTimers.get(session.id);
    if (timer) clearTimeout(timer);
    intakeTimers.delete(session.id);
    const durationMs = Math.min((session.endedAt ?? Date.now()) - session.createdAt, activeWindowMs);
    const channel: CallChannel = session.channel ?? "pstn";
    void budget.record(channel, durationMs);
  });

  /** Kill switch, concurrency, daily counts, then the cost budget. `count` = also count the call. */
  const gate = (caller: string, channel: CallChannel, count: boolean): AdmitResult => {
    const active = store.activeCount(activeWindowMs);
    const pre = limiter.check(caller, active);
    if (!pre.allowed) return pre;
    const refusal = budget.refusal(channel, store.activeChannels(activeWindowMs));
    if (refusal) return { allowed: false, reason: refusal };
    return count ? limiter.admit(caller, active) : pre;
  };

  // Turnstile: required in production (unless ALLOW_BROWSER_WITHOUT_TURNSTILE=1); without it the
  // browser button is switched off entirely, because each token can spend the daily budget.
  const turnstileWarning = turnstileEnvWarning();
  if (turnstileWarning && !deps.turnstile) console.warn(turnstileWarning);
  const turnstileEnv = turnstileFromEnv();
  const turnstile = deps.turnstile ?? (turnstileEnv ? { siteKey: turnstileEnv.siteKey, verify: turnstileVerifier(turnstileEnv.secret) } : undefined);
  const browserFromEnv = deps.browser ?? browserConfigFromEnv;
  const browserBlocked = (deps.requireTurnstile ?? turnstileRequired()) && !turnstile;
  if (browserBlocked && browserFromEnv()) {
    console.error(
      "[browser] browser calling is DISABLED: NODE_ENV=production requires Turnstile (set TURNSTILE_SITE_KEY + TURNSTILE_SECRET, or ALLOW_BROWSER_WITHOUT_TURNSTILE=1 to override)",
    );
  }
  const browserConfig = (): BrowserConfig | undefined => (browserBlocked ? undefined : browserFromEnv());
  const identities = new BrowserIdentities();
  const DAY_CLOSED: ReadonlySet<RejectReason> = new Set(["disabled", "global-limit", "budget"]);
  const BROWSER_PROBE = "client:status-probe";
  const PSTN_PROBE = "status-probe";

  const ttlMs = sessionTtlMs();
  const receipts = deps.receipts ?? new ReceiptStore(receiptDir(), ttlMs);
  const receiptLlm = deps.receiptLlm === null ? undefined : (deps.receiptLlm ?? createReceiptLlm());
  const recap = new RecapService({
    receipts,
    speak: (sessionId, text) => hub.recap(sessionId, text),
    ...(receiptLlm ? { llm: receiptLlm } : {}),
  });
  const recaps = new Map<string, RecapResult>();

  let client: ConferenceApi | undefined;
  const api = deps.api ?? (() => (client ??= twilioClient()));
  let orchestrator: Orchestrator | undefined;
  const orch = (host: string): Orchestrator =>
    (orchestrator ??= new Orchestrator(
      store,
      api,
      {
        host,
        from: optionalEnv("TWILIO_NUMBER") ?? "",
        mockAppSid: optionalEnv("TWIML_APP_MOCK_SID") ?? "",
        coachAppSid: optionalEnv("TWIML_APP_COACH_SID") ?? "",
        timeLimitSec,
        appLegSessionParam: optionalEnv("APP_LEG_SESSION_PARAM") === "1",
        ...(deps.legClaimTimeoutMs ? { legClaimTimeoutMs: deps.legClaimTimeoutMs } : {}),
        ...(deps.createTimeoutMs ? { createTimeoutMs: deps.createTimeoutMs } : {}),
      },
      async (session) => {
        const result = await recap.run(session, host);
        if (!result) return undefined;
        recaps.set(session.id, result);
        return result.waitMs;
      },
    ));

  const app = express();
  app.use(express.urlencoded({ extended: false }));

  const host = (req: Request): string => resolveHost(req.get("host"));
  const xml = (res: Response, body: string): void => {
    res.type("text/xml").send(body);
  };

  /**
   * Backstop for the intake (ConversationRelay has no timeLimit): a call that has not reached the
   * conference `intakeMaxMs` after it started is completed via REST and its session ended, so the
   * budget records the real duration. Twilio's own <Dial timeLimit> covers the conference part.
   */
  const armIntakeTimer = (sessionId: string, callSid: string | undefined, label: string): void => {
    const timer = setTimeout(() => {
      intakeTimers.delete(sessionId);
      const session = store.get(sessionId);
      if (!session || session.status === "ended" || session.status === "live") return;
      console.warn(`[${label}] session ${sessionId} not in the conference after ${Math.round(intakeMaxMs / 1000)}s (status=${session.status}); hanging up`);
      if (callSid) {
        Promise.resolve()
          .then(() => api().calls(callSid).update({ status: "completed" }))
          .catch((err: unknown) => console.error(`[${label}] hanging up ${callSid} failed: ${(err as Error).message}`));
      }
      store.end(sessionId);
    }, intakeMaxMs);
    timer.unref();
    intakeTimers.set(sessionId, timer);
  };

  /** Admit the caller and answer with the intake (shared by phone and browser entry points). */
  const startIntake = (req: Request, res: Response, caller: string, language: Language, channel: CallChannel, label: string): void => {
    const b = req.body as Body;
    const admit = gate(caller, channel, true);
    if (!admit.allowed) {
      console.warn(`[${label}] rejected ${maskPhone(caller)} (${admit.reason})`);
      xml(res, rejectTwiml(REJECT_MESSAGES[admit.reason][language], language));
      return;
    }
    const session = store.create({
      callerNumber: caller,
      // Browser callers are always demo (a client identity is never on the real-mode allowlist).
      mode: channel === "browser" ? "demo" : modeForCaller(caller),
      playbookId: DEFAULT_PLAYBOOK_ID,
      language,
      channel,
      ...(b.CallSid ? { userCallSid: b.CallSid } : {}),
    });
    console.log(
      `[${label}] ${maskPhone(caller)} -> session ${session.id} (mode=${session.mode}, lang=${language}, caller ${admit.callsToday} today, total ${admit.totalToday}/${limits.maxTotalCallsPerDay} today, ~$${budget.spentToday().toFixed(2)} spent)`,
    );
    armIntakeTimer(session.id, b.CallSid, label);
    xml(
      res,
      inboundTwiml({
        host: host(req),
        sessionId: session.id,
        relayToken: store.issueRelayToken(session.id, "intake"),
        language,
        greeting: playbookStrings(session.playbookId, language).intake.greeting,
        voice: voiceFor("INTAKE", language),
      }),
    );
  };

  app.post("/twiml/inbound", verifyTwilio, (req, res) => {
    const b = req.body as Body;
    // `pnpm call-me`: Twilio dialled the user, so the user is `To` (see resolveCallerContext).
    const { caller, language, outbound } = resolveCallerContext(b, req.query as Record<string, unknown>, forcedLanguage());
    startIntake(req, res, caller, language, isBrowserCaller(caller) ? "browser" : "pstn", outbound ? "inbound call-me" : "inbound");
  });

  // Voice URL of the browser TwiML App (TWIML_APP_BROWSER_SID): `From` is `client:<identity>`.
  // Only an identity issued by POST /api/token is accepted, once; its language was validated then.
  app.post("/twiml/browser", verifyTwilio, (req, res) => {
    const b = req.body as Body;
    const cfg = browserConfig();
    if (!cfg) {
      console.warn("[browser] call refused: browser calling is not configured");
      xml(res, rejectTwiml(REJECT_MESSAGES.disabled["en-US"], "en-US"));
      return;
    }
    if (b.ApplicationSid !== cfg.appSid || !isBrowserCaller(b.From)) {
      console.warn(`[browser] call refused: ApplicationSid ${b.ApplicationSid ?? "-"} / From ${maskPhone(b.From)} is not the browser app`);
      xml(res, hangupTwiml());
      return;
    }
    const language = identities.consume(b.From);
    if (!language) {
      console.warn(`[browser] call refused: unknown, expired or reused identity ${b.From ?? "-"}`);
      xml(res, rejectTwiml("This browser call link has expired. Please reload the page and try again. Goodbye.", "en-US"));
      return;
    }
    startIntake(req, res, (b.From ?? "").trim(), language, "browser", "browser");
  });

  app.post("/twiml/after-intake", verifyTwilio, (req, res) => {
    const b = req.body as Body;
    // HandoffData is unverified on a real call: log field names + lengths only (it carries the
    // caller's spoken goal, so never the raw values).
    console.log(`[after-intake] CallStatus=${b.CallStatus ?? "-"} fields: ${describeBody(b)}`);
    const handoff = parseHandoff(b.HandoffData);
    const querySessionId = typeof req.query.sessionId === "string" ? req.query.sessionId : undefined;
    const session = store.get(handoff?.sessionId) ?? store.get(querySessionId) ?? store.byCallSid(b.CallSid);
    const language: Language = session?.language ?? languageForCaller(b.From, forcedLanguage());

    if (b.CallStatus === "completed") {
      if (session) store.end(session.id);
      xml(res, hangupTwiml());
      return;
    }
    if (!session || session.status === "ended") {
      console.error(`[after-intake] no session (handoff=${handoff?.sessionId ?? "-"} query=${querySessionId ?? "-"})`);
      xml(res, rejectTwiml(playbookStrings(undefined, language).sessionEnded, language));
      return;
    }
    if (handoff?.goal) session.goal = handoff.goal;
    if (b.CallSid) {
      session.userCallSid ??= b.CallSid;
      store.attachCallSid(session.id, b.CallSid);
    }
    session.status = "connecting";
    const strings = playbookStrings(session.playbookId, session.language);
    xml(
      res,
      conferenceJoinTwiml({
        host: host(req),
        conferenceName: conferenceNameFor(session.id),
        language: session.language,
        connecting: strings.intake.connecting,
        goodbye: strings.sessionEnded,
        timeLimitSec,
      }),
    );
  });

  // TwiML App legs carry no session id of their own. Log the (masked) body + query so the first real
  // call shows which fields could identify the session (ParentCallSid? forwarded ?sessionId=?).
  // The ?sessionId= hint is only honoured when the orchestrator appends it (APP_LEG_SESSION_PARAM=1).
  const APP_LEG_LOG_FIELDS = new Set(["CallSid", "ParentCallSid", "CallStatus", "Direction", "ApplicationSid", "sessionId"]);
  const appLegHint = (req: Request, b: Body): string | undefined => {
    if (optionalEnv("APP_LEG_SESSION_PARAM") !== "1") return undefined;
    const fromQuery = typeof req.query.sessionId === "string" ? req.query.sessionId : undefined;
    return fromQuery ?? b.sessionId;
  };
  const logAppLeg = (kind: string, req: Request, b: Body): void => {
    // Allowlisted fields only; everything else is reduced to field names + lengths.
    const pick = (src: Record<string, unknown>): Record<string, unknown> =>
      Object.fromEntries(Object.entries(src).filter(([key]) => APP_LEG_LOG_FIELDS.has(key)));
    const rest = (src: Record<string, unknown>): Record<string, unknown> =>
      Object.fromEntries(Object.entries(src).filter(([key]) => !APP_LEG_LOG_FIELDS.has(key)));
    const query = req.query as Record<string, unknown>;
    console.log(
      `[twiml/${kind}] body ${JSON.stringify(maskBody(pick(b)))} other [${describeBody(rest(b))}] query ${JSON.stringify(pick(query))} other [${describeBody(rest(query))}]`,
    );
  };

  // TwiML App AP_MOCK voice URL.
  app.post("/twiml/mock", verifyTwilio, (req, res) => {
    const b = req.body as Body;
    logAppLeg("mock", req, b);
    const session = store.resolveLeg("opponent", b.CallSid, appLegHint(req, b), b.ApplicationSid);
    if (!session || session.status === "ended") {
      // Unclaimed, retired (hung up) or ended leg: plain Hangup, no relay URL and no token.
      console.error(`[twiml/mock] no pending session for ${b.CallSid ?? "-"}`);
      xml(res, hangupTwiml());
      return;
    }
    const strings = playbookStrings(session.playbookId, session.language);
    xml(
      res,
      mockOpponentTwiml({
        host: host(req),
        sessionId: session.id,
        relayToken: store.issueRelayToken(session.id, "mock"),
        language: session.language,
        greeting: strings.opponent.greeting,
        voice: voiceFor("MOCK", session.language),
      }),
    );
  });

  // TwiML App AP_COACH voice URL.
  app.post("/twiml/coach", verifyTwilio, (req, res) => {
    const b = req.body as Body;
    logAppLeg("coach", req, b);
    const session = store.resolveLeg("coach", b.CallSid, appLegHint(req, b), b.ApplicationSid);
    if (!session || session.status === "ended") {
      // Unclaimed, retired (hung up) or ended leg: plain Hangup, no relay URL and no token.
      console.error(`[twiml/coach] no pending session for ${b.CallSid ?? "-"}`);
      xml(res, hangupTwiml());
      return;
    }
    const strings = playbookStrings(session.playbookId, session.language);
    xml(
      res,
      coachTwiml({
        host: host(req),
        sessionId: session.id,
        relayToken: store.issueRelayToken(session.id, "coach"),
        language: session.language,
        greeting: strings.coach.greeting,
        voice: voiceFor("COACH", session.language),
      }),
    );
  });

  // Real mode (M2 stub): outbound PSTN counterpart; disclosure always plays first.
  app.post("/twiml/opponent-join", verifyTwilio, (req, res) => {
    const session = store.get(typeof req.query.sessionId === "string" ? req.query.sessionId : undefined);
    if (!session || session.mode !== "real") {
      xml(res, rejectTwiml("Goodbye.", "en-US"));
      return;
    }
    xml(
      res,
      realOpponentTwiml({
        host: host(req),
        conferenceName: conferenceNameFor(session.id),
        language: session.language,
        disclosure: playbookStrings(session.playbookId, session.language).disclosure,
        timeLimitSec,
      }),
    );
  });

  app.post("/status/conference", verifyTwilio, (req, res) => {
    // Acknowledge immediately: adding legs takes several REST round-trips plus role-lock waits.
    res.sendStatus(204);
    handleConferenceStatus(req.body as Body, store, orch(host(req)))
      .then((summary) => console.log(`[status/conference] ${summary}`))
      .catch((err: unknown) => console.error(`[status/conference] handler failed: ${(err as Error).message}`));
  });

  // The caller's own call (set as the number's Status Callback URL by `setup-twilio --number`):
  // a caller who hangs up during intake frees the concurrency slot right away.
  app.post("/status/call", verifyTwilio, (req, res) => {
    res.sendStatus(204);
    const b = req.body as Body;
    const session = store.byCallSid(b.CallSid);
    console.log(`[status/call] CallStatus=${b.CallStatus ?? "-"} session=${session?.id ?? "-"}`);
    if (!session || !b.CallStatus || !TERMINAL_CALL_STATUSES.has(b.CallStatus) || session.status === "ended") return;
    if (session.status === "live") {
      orch(host(req))
        .endConference(session, `caller-${b.CallStatus}`)
        .catch((err: unknown) => console.error(`[status/call] ending conference failed: ${(err as Error).message}`));
    } else {
      store.end(session.id);
    }
  });

  app.post("/status/:kind", verifyTwilio, (req, res) => {
    const b = req.body as Body;
    const fields = ["StatusCallbackEvent", "CallStatus", "CallSid", "ConferenceSid", "ErrorCode", "ErrorMessage"];
    const summary = fields
      .filter((f) => b[f])
      .map((f) => `${f}=${b[f]}`)
      .join(" ");
    console.log(`[status/${req.params.kind}] ${summary}`);
    res.sendStatus(204);
  });

  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });

  // Receipt page (M4): /r/<6-char code>, spoken in the recap at the end of the call.
  app.use(receiptRouter(receipts));

  // Landing page, browser calling (token) and public status (M6).
  app.use(
    webRouter({
      view: () => {
        const phoneNumber = optionalEnv("TWILIO_NUMBER");
        const repoUrl = optionalEnv("REPO_URL");
        return {
          browserConfigured: browserConfig() !== undefined,
          ...(phoneNumber ? { phoneNumber } : {}),
          ...(repoUrl && /^https:\/\//.test(repoUrl) ? { repoUrl } : {}),
          ...(turnstile ? { turnstileSiteKey: turnstile.siteKey } : {}),
        };
      },
      browser: browserConfig,
      identities,
      gate: {
        check: () => {
          const r = gate(BROWSER_PROBE, "browser", false);
          return r.allowed ? undefined : r.reason;
        },
        status: () => {
          const pstn = gate(PSTN_PROBE, "pstn", false);
          const open = pstn.allowed || !DAY_CLOSED.has(pstn.reason);
          const web = gate(BROWSER_PROBE, "browser", false);
          const browser = open && browserConfig() !== undefined && (web.allowed || web.reason === "busy");
          return { open, browser };
        },
      },
      ipQuota: { allow: (ip) => limiter.ipAllowed(ip), count: (ip) => limiter.countIp(ip) },
      ...(turnstile ? { verifyTurnstile: turnstile.verify } : {}),
    }),
  );

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD_BYTES });
  const routes: Record<string, { name: RelayRoute; handle: (ws: WebSocket, sessionId: string | undefined) => void }> = {
    "/relay/intake": { name: "intake", handle: (ws, id) => handleIntake(ws, store, id) },
    "/relay/mock": { name: "mock", handle: (ws, id) => handleMock(ws, store, hub, llm, id, coachLlm) },
    "/relay/coach": { name: "coach", handle: (ws, id) => handleCoach(ws, store, hub, id) },
  };
  const refuse = (socket: Duplex, status: number, text: string): void => {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const route = routes[url.pathname];
    if (!route) {
      socket.destroy();
      return;
    }
    if (wss.clients.size >= maxWsConnections) {
      console.warn(`[ws ${url.pathname}] refused: ${wss.clients.size} active connections (max ${maxWsConnections})`);
      refuse(socket, 503, "Service Unavailable");
      return;
    }
    // Auth: a valid Twilio signature, or the single-use token from our own TwiML URL (consumed here).
    const querySession = url.searchParams.get("session") ?? undefined;
    const tokenSession = store.consumeRelayToken(querySession, route.name, url.searchParams.get("token") ?? undefined);
    let boundSessionId = tokenSession?.id;
    if (!signatureCheckDisabled()) {
      const sig = checkWsSignature(req);
      if (sig === "invalid") console.warn(`[ws ${url.pathname}] X-Twilio-Signature did not validate; falling back to session token`);
      if (sig !== "valid" && !tokenSession) {
        console.warn(`[ws ${url.pathname}] refused: no valid signature or session token`);
        refuse(socket, 401, "Unauthorized");
        return;
      }
      if (sig === "valid" && !boundSessionId && querySession && store.get(querySession)) boundSessionId = querySession;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("error", (err) => console.error(`[ws ${url.pathname}] socket error: ${err.message}`));
      route.handle(ws, boundSessionId);
    });
  });

  const purgeTimer = setInterval(() => {
    const purged = store.purge(ttlMs);
    if (purged > 0) console.log(`[store] purged ${purged} session(s) older than ${Math.round(ttlMs / 86_400_000)} day(s)`);
    for (const id of recaps.keys()) if (!store.get(id)) recaps.delete(id);
    receipts
      .purge()
      .then((n) => {
        if (n > 0) console.log(`[receipt] purged ${n} receipt(s) older than ${Math.round(ttlMs / 86_400_000)} day(s)`);
      })
      .catch((err: unknown) => console.error(`[receipt] purge failed: ${(err as Error).message}`));
  }, PURGE_INTERVAL_MS);
  purgeTimer.unref();
  const clearIntakeTimers = (): void => {
    for (const timer of intakeTimers.values()) clearTimeout(timer);
    intakeTimers.clear();
  };
  server.on("close", () => {
    clearInterval(purgeTimer);
    clearIntakeTimers();
  });

  const shutdown = async (): Promise<void> => {
    clearIntakeTimers();
    // Sessions still running are charged up to now (store.end -> onEnd -> budget.record).
    const cutoff = Date.now() - activeWindowMs;
    const running = store.all().filter((s) => s.status !== "ended" && s.createdAt >= cutoff);
    for (const s of running) store.end(s.id);
    if (running.length > 0) console.warn(`[shutdown] recorded ${running.length} running session(s) in the budget (estimated until now)`);
    await Promise.all([budget.flush(), limiter.flush()]);
  };

  return { server, store, hub, receipts, recap, recaps, shutdown };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Balance watch: below MIN_BALANCE_USD new calls are refused (automatic kill switch).
  // Uses the Auth Token client (an API key cannot read the balance). BALANCE_CHECK=0 turns it off.
  let balance: BalanceWatch | undefined;
  if (optionalEnv("BALANCE_CHECK") !== "0" && optionalEnv("TWILIO_ACCOUNT_SID")) {
    const accountClient = twilioAccountClient();
    if (accountClient) {
      balance = new BalanceWatch(
        async () => {
          const b = await accountClient.balance.fetch();
          return { balance: b.balance, currency: b.currency };
        },
        minBalanceFromEnv(),
        { failClosed: balanceFailClosedFromEnv() },
      );
      balance.start();
    } else {
      console.error("[balance] TWILIO_AUTH_TOKEN is not set: the balance watch is OFF (set BALANCE_CHECK=0 to silence)");
    }
  }
  const { server, shutdown } = buildServer(balance ? { balanceLow: () => balance.isLow() } : {});
  server.listen(PORT, () => {
    const llmState = optionalEnv("ANTHROPIC_API_KEY") ? "LLM on" : "LLM off (scripted fallback)";
    console.log(`Second Ear server on :${PORT} (${llmState})`);
    const warning = signatureModeWarning();
    if (warning) console.error(warning);
  });

  // Graceful stop (podman stop / systemctl stop send SIGTERM): charge running sessions, flush files.
  let stopping = false;
  const stop = (signal: NodeJS.Signals): void => {
    if (stopping) return;
    stopping = true;
    console.log(`[shutdown] ${signal}: recording running sessions and saving counters`);
    balance?.stop();
    server.close();
    const force = setTimeout(() => process.exit(0), 5000);
    force.unref();
    shutdown()
      .catch((err: unknown) => console.error(`[shutdown] failed: ${(err as Error).message}`))
      .finally(() => process.exit(0));
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
