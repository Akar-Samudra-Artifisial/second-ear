import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Language, Session, SessionMode, Speaker, TranscriptLine } from "./types.js";

export type LegRole = "opponent" | "coach";

interface PendingLeg {
  sessionId: string;
  at: number;
  /** TwiML App SID the claiming webhook must carry as ApplicationSid (unset = not checked). */
  appSid?: string;
  /** Resolves the orchestrator's wait with the CallSid that claimed the leg (undefined = cancelled). */
  settle: (callSid: string | undefined) => void;
  /** Timed out: kept only to absorb (refuse + retire) a late webhook for it, never claimable. */
  abandoned?: boolean;
}

const PENDING_TTL_MS = 90_000;

/** A retired (hung up) leg CallSid is remembered this long; Twilio webhooks arrive within seconds. */
const RETIRED_CALL_TTL_MS = 60 * 60 * 1000;

export type RelayRoute = "intake" | "mock" | "coach";

/** Relay WebSocket tokens are single-use and expire after this long if never used. */
export const RELAY_TOKEN_TTL_MS = 10 * 60 * 1000;

/**
 * A session that has not reached the conference within this long (caller hung up during intake,
 * after-intake never came) stops holding a concurrency slot.
 */
export const PREJOIN_TTL_MS = 90_000;

interface RelayTokenEntry {
  sessionId: string;
  route: RelayRoute;
  expiresAt: number;
}

/** Ended sessions (and their raw transcript) are kept this long for the recap/receipt, then purged. */
export const DEFAULT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export const SESSION_ID_PATTERN = /^[a-f0-9]{12}$/;

export function newSessionId(): string {
  return randomBytes(6).toString("hex");
}

/**
 * In-memory session store (M1). Swap for SQLite later; keep the surface small.
 * Not shared across processes: run a single server instance.
 */
export class SessionStore {
  private readonly sessions = new Map<string, Session>();
  private readonly byCall = new Map<string, string>();
  private readonly pending: Record<LegRole, PendingLeg[]> = { opponent: [], coach: [] };
  private readonly relayTokens = new Map<string, RelayTokenEntry>();
  /** CallSids the orchestrator hung up/abandoned -> when (late webhooks for them are refused). */
  private readonly retiredCalls = new Map<string, number>();
  private readonly endListeners: Array<(session: Session) => void> = [];

  constructor(private readonly now: () => number = Date.now) {}

  create(input: {
    callerNumber: string;
    mode: SessionMode;
    playbookId: string;
    language: Language;
    userCallSid?: string;
    channel?: "pstn" | "browser";
  }): Session {
    const session: Session = {
      id: newSessionId(),
      mode: input.mode,
      playbookId: input.playbookId,
      language: input.language,
      callerNumber: input.callerNumber,
      ...(input.channel ? { channel: input.channel } : {}),
      status: "intake",
      participantsRequested: false,
      transcript: [],
      createdAt: this.now(),
      ...(input.userCallSid ? { userCallSid: input.userCallSid } : {}),
    };
    this.sessions.set(session.id, session);
    if (input.userCallSid) this.byCall.set(input.userCallSid, session.id);
    return session;
  }

  get(id: string | undefined): Session | undefined {
    return id ? this.sessions.get(id) : undefined;
  }

  byCallSid(callSid: string | undefined): Session | undefined {
    return callSid ? this.get(this.byCall.get(callSid)) : undefined;
  }

  attachCallSid(sessionId: string, callSid: string): void {
    if (this.sessions.has(sessionId)) this.byCall.set(callSid, sessionId);
  }

  /**
   * Forget a CallSid (leg abandoned/hung up) and retire it, so a late webhook for it cannot claim a
   * pending slot (of this or another session) and its relay socket is refused.
   */
  detachCallSid(callSid: string): void {
    this.byCall.delete(callSid);
    this.pruneRetired();
    this.retiredCalls.set(callSid, this.now());
  }

  /** True when this CallSid was hung up/abandoned by the orchestrator (kept for RETIRED_CALL_TTL_MS). */
  isRetired(callSid: string | undefined): boolean {
    return callSid !== undefined && this.retiredCalls.has(callSid);
  }

  /** True when the CallSid is currently attached to this session (a claimed, live leg). */
  ownsCallSid(sessionId: string, callSid: string | undefined): boolean {
    return callSid !== undefined && this.byCall.get(callSid) === sessionId;
  }

  private pruneRetired(): void {
    const cutoff = this.now() - RETIRED_CALL_TTL_MS;
    for (const [sid, at] of this.retiredCalls) if (at < cutoff) this.retiredCalls.delete(sid);
  }

  /** Append a transcript line; returns it (undefined for an unknown session). */
  addLine(sessionId: string, speaker: Speaker, text: string): TranscriptLine | undefined {
    const session = this.get(sessionId);
    if (!session) return undefined;
    const line: TranscriptLine = { speaker, text, at: this.now() };
    session.transcript.push(line);
    return line;
  }

  /**
   * Issue a single-use token for one relay WebSocket (`wss://…/relay/<route>?session=&token=`).
   * Each TwiML render gets its own token; it is consumed by the first upgrade or expires.
   */
  issueRelayToken(sessionId: string, route: RelayRoute): string {
    this.pruneRelayTokens();
    const token = randomBytes(16).toString("hex");
    this.relayTokens.set(token, { sessionId, route, expiresAt: this.now() + RELAY_TOKEN_TTL_MS });
    return token;
  }

  /** Validate AND consume a relay token for a live (not ended) session on the given route. */
  consumeRelayToken(sessionId: string | undefined, route: RelayRoute, token: string | undefined): Session | undefined {
    if (!sessionId || !token) return undefined;
    const entry = this.relayTokens.get(token);
    if (!entry || entry.expiresAt < this.now()) return undefined;
    const a = Buffer.from(entry.sessionId);
    const b = Buffer.from(sessionId);
    if (a.length !== b.length || !timingSafeEqual(a, b) || entry.route !== route) return undefined;
    const session = this.get(sessionId);
    if (!session || session.status === "ended") return undefined;
    this.relayTokens.delete(token);
    return session;
  }

  private pruneRelayTokens(): void {
    const now = this.now();
    for (const [token, entry] of this.relayTokens) if (entry.expiresAt < now) this.relayTokens.delete(token);
  }

  /**
   * Record that a leg for this session is about to be dialed (TwiML App calls carry no session id).
   * The orchestrator holds a per-role lock while a leg is pending, so at most one entry per role
   * is outstanding. Resolves with the CallSid of the TwiML App webhook that claimed it (for an
   * `app:AP…` participant this is NOT the participant CallSid), or undefined when cancelled.
   * `appSid`: when set, only a webhook carrying this ApplicationSid can claim the slot.
   */
  expectLeg(role: LegRole, sessionId: string, appSid?: string): Promise<string | undefined> {
    return new Promise((resolve) => {
      this.pending[role].push({ sessionId, at: this.now(), settle: resolve, ...(appSid ? { appSid } : {}) });
    });
  }

  /** Drop the pending entry (dial failed, timed out, or session ended). Idempotent. */
  cancelLeg(role: LegRole, sessionId: string): void {
    const list = this.pending[role];
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const entry = list[i]!;
      if (entry.sessionId === sessionId) {
        list.splice(i, 1);
        entry.settle(undefined);
      }
    }
  }

  /**
   * The leg timed out: keep its slot as a quarantine (until {@link cancelLeg}) so a late webhook for
   * it is refused and retired instead of falling through to the next session's slot.
   */
  abandonLeg(role: LegRole, sessionId: string): void {
    for (const entry of this.pending[role]) {
      if (entry.sessionId === sessionId && !entry.abandoned) {
        entry.abandoned = true;
        entry.settle(undefined);
      }
    }
  }

  /** Claimable (not quarantined) pending slots of this role. */
  pendingCount(role: LegRole): number {
    return this.pending[role].filter((p) => !p.abandoned).length;
  }

  /**
   * Resolve which session a freshly answered TwiML App leg belongs to. For an `app:AP…` participant
   * Twilio creates two calls: the participant call (CallSid returned by participants.create) and the
   * call that rings the TwiML App (CallSid of this webhook), with no field linking them. So a
   * webhook only ever claims a PENDING slot of its role, whose ApplicationSid matches, in order:
   * 1. a slot of the session this CallSid is already attached to;
   * 2. a slot of the explicit session hint (`?sessionId=`, only with APP_LEG_SESSION_PARAM=1);
   *    a hint naming a session without a slot is refused, never matched to another session;
   * 3. the single pending slot of that role (guaranteed unique by the orchestrator's role lock),
   *    unless the CallSid is already attached to another session.
   * No pending slot (never expected, already claimed) or a retired CallSid -> refused. A slot that
   * timed out ({@link abandonLeg}) absorbs the late webhook: refused and its CallSid retired.
   */
  resolveLeg(
    role: LegRole,
    callSid: string | undefined,
    hintSessionId?: string,
    applicationSid?: string,
  ): Session | undefined {
    if (this.isRetired(callSid)) {
      console.warn(`[store] late ${role} webhook for retired leg ${callSid}; refusing`);
      return undefined;
    }
    const cutoff = this.now() - PENDING_TTL_MS;
    const list = this.pending[role];
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const entry = list[i]!;
      if (entry.at < cutoff) {
        list.splice(i, 1);
        entry.settle(undefined);
      }
    }

    const claim = (idx: number): Session | undefined => {
      const quarantined = list[idx];
      if (quarantined?.abandoned) {
        // Late webhook of a leg that already timed out: refuse it (the slot stays as quarantine).
        console.warn(`[store] late ${role} webhook ${callSid ?? "-"} for timed-out leg of ${quarantined.sessionId}; refusing`);
        if (callSid) this.detachCallSid(callSid);
        return undefined;
      }
      const [entry] = list.splice(idx, 1);
      if (!entry) return undefined;
      const session = this.get(entry.sessionId);
      if (session && callSid) this.attachCallSid(session.id, callSid);
      entry.settle(callSid);
      return session;
    };

    if (list.length === 0) {
      console.warn(`[store] ${role} webhook ${callSid ?? "-"} with no pending slot (unexpected or already claimed); refusing`);
      return undefined;
    }
    const eligible = (p: PendingLeg): boolean => !p.appSid || p.appSid === applicationSid;
    const candidates = list.map((p, idx) => ({ p, idx })).filter(({ p }) => eligible(p));
    if (candidates.length === 0) {
      console.warn(`[store] ${role} webhook ${callSid ?? "-"} ApplicationSid ${applicationSid ?? "-"} does not match the pending slot; refusing`);
      return undefined;
    }

    const known = this.byCallSid(callSid);
    const knownMatch = known ? candidates.find(({ p }) => p.sessionId === known.id) : undefined;
    if (knownMatch) return claim(knownMatch.idx);
    if (hintSessionId) {
      const hinted = candidates.find(({ p }) => p.sessionId === hintSessionId);
      if (hinted) return claim(hinted.idx);
      // The leg names another session that has no slot (timed out, ended): never take someone else's.
      console.warn(`[store] ${role} webhook ${callSid ?? "-"} hints session ${hintSessionId} with no pending slot; refusing`);
      return undefined;
    }
    if (candidates.length > 1) {
      // Should not happen (role lock); refuse to guess rather than cross sessions.
      console.error(`[store] ${candidates.length} pending ${role} legs; refusing ambiguous match`);
      return undefined;
    }
    if (callSid && this.byCall.has(callSid)) {
      // This CallSid already belongs to another session's leg: never let it take this slot.
      console.warn(`[store] ${role} webhook ${callSid} is attached to another session; refusing`);
      return undefined;
    }
    return claim(candidates[0]!.idx);
  }

  /** Called once per session when it ends (e.g. to record its estimated cost). */
  onEnd(listener: (session: Session) => void): void {
    this.endListeners.push(listener);
  }

  end(sessionId: string): void {
    const session = this.get(sessionId);
    if (session && session.status !== "ended") {
      session.status = "ended";
      session.endedAt = this.now();
      for (const listener of this.endListeners) {
        try {
          listener(session);
        } catch (err) {
          console.error(`[store] end listener failed for ${session.id}: ${(err as Error).message}`);
        }
      }
    }
  }

  /** Channels of the sessions currently holding a slot (see {@link activeCount}). */
  activeChannels(windowMs: number): Array<"pstn" | "browser"> {
    return this.activeSessions(windowMs).map((s) => s.channel ?? "pstn");
  }

  /**
   * Sessions still holding a concurrency slot: not ended, created within `windowMs`, and — if they
   * never reached the conference — created within PREJOIN_TTL_MS (abandoned intakes free up fast).
   */
  activeCount(windowMs: number): number {
    return this.activeSessions(windowMs).length;
  }

  private activeSessions(windowMs: number): Session[] {
    const now = this.now();
    const active: Session[] = [];
    for (const s of this.sessions.values()) {
      if (s.status === "ended" || s.createdAt < now - windowMs) continue;
      if (s.status !== "live" && s.createdAt < now - PREJOIN_TTL_MS) continue;
      active.push(s);
    }
    return active;
  }

  /** Remove sessions (and their CallSid index) older than the TTL. Returns how many were purged. */
  purge(ttlMs: number = DEFAULT_SESSION_TTL_MS): number {
    const cutoff = this.now() - ttlMs;
    const removed = new Set<string>();
    for (const [id, s] of this.sessions) {
      if ((s.endedAt ?? s.createdAt) < cutoff) {
        this.sessions.delete(id);
        removed.add(id);
      }
    }
    if (removed.size > 0) {
      for (const [callSid, id] of this.byCall) if (removed.has(id)) this.byCall.delete(callSid);
    }
    return removed.size;
  }

  all(): Session[] {
    return [...this.sessions.values()];
  }
}
