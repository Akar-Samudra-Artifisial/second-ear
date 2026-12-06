import type { ParticipantListInstanceCreateOptions } from "twilio/lib/rest/api/v2010/account/conference/participant.js";
import { printTwilioError } from "../config.js";
import type { LegRole, SessionStore } from "../session/store.js";
import type { Session } from "../session/types.js";
import { RECAP_MAX_MS } from "../receipt/recap.js";

/** The slice of the Twilio REST client the orchestrator needs (lets tests inject a fake). */
export interface ConferenceApi {
  conferences(sid: string): {
    participants: { create(opts: ParticipantListInstanceCreateOptions): Promise<{ callSid: string }> };
    update(opts: { status: "completed" }): Promise<unknown>;
  };
  calls(sid: string): { update(opts: { status: "completed" }): Promise<unknown> };
}

export interface OrchestratorConfig {
  host: string;
  /** Twilio number used as caller ID for the AI legs. */
  from: string;
  mockAppSid: string;
  coachAppSid: string;
  timeLimitSec: number;
  /** How long a role lock waits for the TwiML App webhook to claim the leg (default 5 s). */
  legClaimTimeoutMs?: number;
  /** Deadline for participants.create so a hung REST call cannot hold a role lock (default 15 s). */
  createTimeoutMs?: number;
  /**
   * Append `?sessionId=` to `app:AP…` targets. Unverified whether Twilio forwards it to the App's
   * voice URL, so it is opt-in (APP_LEG_SESSION_PARAM=1); the role lock is the guarantee either way.
   */
  appLegSessionParam?: boolean;
  /**
   * After a leg's webhook timed out, its role lock stays held (slot quarantined) this long so a late
   * webhook of that leg is refused instead of claiming the next session's slot. Default: twice the
   * claim timeout (10 s). The caller is not delayed; only the next leg of that role waits.
   */
  lateLegCooldownMs?: number;
}

const DEFAULT_LEG_CLAIM_TIMEOUT_MS = 5_000;
const LATE_LEG_COOLDOWN_FACTOR = 2;
const DEFAULT_CREATE_TIMEOUT_MS = 15_000;
const COACH_ATTEMPTS = 2;

type LegFailure = "ended" | "create-failed" | "create-timeout" | "no-webhook";
/** callSid = participant call (participants.create); appCallSid = call that hit the TwiML App webhook. */
type LegOutcome = { ok: true; callSid: string; appCallSid: string } | { ok: false; reason: LegFailure };

/** Twilio 20404 / HTTP 404: the call or conference is already gone (e.g. it ended on its own). */
function isNotFound(err: unknown): boolean {
  const e = err as { code?: number; status?: number };
  return e?.code === 20404 || e?.status === 404;
}

class CreateTimeoutError extends Error {
  constructor(readonly ms: number) {
    super(`participants.create did not answer within ${ms} ms`);
    this.name = "CreateTimeoutError";
  }
}

/** Function (not an inline comparison) so TypeScript does not narrow status across awaits. */
function isEnded(session: Session): boolean {
  return session.status === "ended";
}

/**
 * Adds the counterpart and the coach once the caller is in the conference, and ends the
 * conference server-side (the user leg has endConferenceOnExit=false).
 *
 * TwiML App legs (`app:AP…`) do not tell us which session they belong to. To match them
 * deterministically with several callers at once, dialing a leg of a given role holds a global
 * per-role lock: expectLeg -> participants.create (15 s deadline) -> wait until the webhook claims
 * it (5 s) -> release. A leg whose webhook never arrives is hung up: no counterpart ends the
 * session; no coach is retried once, then ends the session.
 */
export class Orchestrator {
  private readonly backstops = new Map<string, NodeJS.Timeout>();
  private readonly locks: Record<LegRole, Promise<void>> = { opponent: Promise.resolve(), coach: Promise.resolve() };

  private readonly recapTimers = new Map<string, NodeJS.Timeout>();
  private readonly recapping = new Set<string>();

  /**
   * `recap`: speaks the end-of-call recap to the caller and resolves with how long to keep the call
   * open for it (capped at {@link RECAP_MAX_MS}); undefined = nothing spoken, end right away.
   */
  constructor(
    private readonly store: SessionStore,
    private readonly api: () => ConferenceApi,
    private readonly cfg: OrchestratorConfig,
    private readonly recap?: (session: Session) => Promise<number | undefined>,
  ) {}

  /**
   * The counterpart left (Dana's relay ended): the caller and the coach are still in the
   * conference. Speak the recap, then close the conference after it (at most RECAP_MAX_MS).
   * Resolves once the close is scheduled (or done). Idempotent.
   */
  async onOpponentLeft(session: Session): Promise<void> {
    if (isEnded(session) || this.recapping.has(session.id)) return;
    if (!this.recap) {
      await this.endConference(session, "opponent-left");
      return;
    }
    this.recapping.add(session.id);
    const started = Date.now();
    let waitMs: number | undefined;
    try {
      waitMs = await this.withDeadline(this.recap(session), RECAP_MAX_MS);
    } catch (err) {
      console.error(`[orch ${session.id}] recap failed: ${(err as Error).message}`);
    }
    if (isEnded(session)) return; // the caller hung up meanwhile
    const remaining = Math.min(waitMs ?? 0, RECAP_MAX_MS - (Date.now() - started));
    if (remaining <= 0) {
      await this.endConference(session, waitMs === undefined ? "opponent-left" : "recap-done");
      return;
    }
    console.log(`[orch ${session.id}] recap spoken; closing the conference in ${remaining} ms`);
    const timer = setTimeout(() => {
      this.recapTimers.delete(session.id);
      void this.endConference(session, "recap-done");
    }, remaining);
    timer.unref();
    this.recapTimers.set(session.id, timer);
  }

  /** Resolves undefined when `promise` takes longer than `ms`. */
  private async withDeadline<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), ms);
      timer.unref();
    });
    try {
      return await Promise.race([promise, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  async onUserJoined(session: Session, conferenceSid: string, userCallSid: string): Promise<void> {
    if (session.participantsRequested || session.status === "ended") return;
    session.participantsRequested = true;
    session.conferenceSid = conferenceSid;
    session.userCallSid ??= userCallSid;
    session.status = "live";
    this.armBackstop(session);

    if (session.mode === "real") {
      // TODO(M2): dial the real counterpart via calls.create(url=/twiml/opponent-join) so the
      // disclosure (realOpponentTwiml) always plays first. M1 falls back to the mock.
      console.warn(`[orch ${session.id}] real mode not implemented in M1; using mock opponent`);
    }

    const common = {
      from: this.cfg.from,
      timeLimit: this.cfg.timeLimitSec,
      statusCallback: `https://${this.cfg.host}/status/participant`,
      statusCallbackMethod: "POST",
      statusCallbackEvent: ["initiated", "answered", "completed"],
    };

    const opponent = await this.addLeg(session, "opponent", {
      ...common,
      to: this.appTarget(this.cfg.mockAppSid, session),
      label: "opponent",
    });
    if (!opponent.ok) {
      // Without a counterpart the caller would sit alone (and be billed) until the time limit.
      if (opponent.reason !== "ended") await this.endConference(session, `opponent-${opponent.reason}`);
      return;
    }
    session.opponentCallSid = opponent.callSid;
    session.opponentAppCallSid = opponent.appCallSid;
    console.log(`[orch ${session.id}] opponent leg ${opponent.callSid} (app call ${opponent.appCallSid})`);

    // The coach is the product (whispers); retry once, then end rather than bill a coach-less call.
    for (let attempt = 1; attempt <= COACH_ATTEMPTS; attempt += 1) {
      const coach = await this.addLeg(session, "coach", {
        ...common,
        to: this.appTarget(this.cfg.coachAppSid, session),
        label: "coach",
        coaching: true,
        callSidToCoach: session.userCallSid,
      });
      if (coach.ok) {
        session.coachCallSid = coach.callSid;
        session.coachAppCallSid = coach.appCallSid;
        console.log(
          `[orch ${session.id}] coach leg ${coach.callSid} (app call ${coach.appCallSid}) coaching ${session.userCallSid}`,
        );
        return;
      }
      if (coach.reason === "ended") return;
      console.warn(`[orch ${session.id}] coach attempt ${attempt}/${COACH_ATTEMPTS} failed (${coach.reason})`);
      if (attempt === COACH_ATTEMPTS) await this.endConference(session, `coach-${coach.reason}`);
    }
  }

  /**
   * Dial one TwiML App leg under the role lock and wait until its webhook claims it. Never throws.
   * Any leg that was created but cannot be used (session ended, webhook never came) is hung up.
   */
  private async addLeg(session: Session, role: LegRole, opts: ParticipantListInstanceCreateOptions): Promise<LegOutcome> {
    return this.withRoleLock(role, async (hold): Promise<LegOutcome> => {
      if (isEnded(session) || !session.conferenceSid) return { ok: false, reason: "ended" };
      const claimed = this.store.expectLeg(role, session.id, role === "coach" ? this.cfg.coachAppSid : this.cfg.mockAppSid);
      let quarantined = false;
      try {
        let callSid: string;
        try {
          callSid = await this.createParticipant(session, role, session.conferenceSid, opts);
        } catch (err) {
          if (err instanceof CreateTimeoutError) {
            console.error(`[orch ${session.id}] ${role} participants.create gave no answer in ${err.ms} ms`);
            return { ok: false, reason: "create-timeout" };
          }
          printTwilioError(`[orch ${session.id}] adding ${role} failed`, err);
          return { ok: false, reason: "create-failed" };
        }
        this.store.attachCallSid(session.id, callSid);
        // Re-check after every await: the caller may hang up while Twilio is dialing.
        if (isEnded(session)) {
          await this.hangUpOrphan(session, callSid, role);
          return { ok: false, reason: "ended" };
        }
        const claim = await this.waitForClaim(claimed);
        if (claim === "timeout" || claim === undefined) {
          // The app call's CallSid is unknown (it differs from callSid), so it cannot be retired:
          // keep the slot quarantined and the role lock held until a late webhook is unlikely.
          this.store.abandonLeg(role, session.id);
          quarantined = true;
          hold(this.lateLegCooldownMs(), () => this.store.cancelLeg(role, session.id));
        }
        if (isEnded(session)) {
          if (typeof claim === "string" && claim !== callSid) this.store.detachCallSid(claim);
          await this.hangUpOrphan(session, callSid, role);
          return { ok: false, reason: "ended" };
        }
        if (claim === "timeout" || claim === undefined) {
          console.warn(`[orch ${session.id}] ${role} webhook not seen for ${callSid}; hanging the leg up`);
          await this.hangUpLeg(session, callSid, role);
          return { ok: false, reason: "no-webhook" };
        }
        // For `app:AP…` targets the webhook's CallSid (claim) differs from the participant CallSid:
        // Twilio creates a separate call to the TwiML App. Both stay attached to this session.
        return { ok: true, callSid, appCallSid: claim };
      } finally {
        if (!quarantined) this.store.cancelLeg(role, session.id);
      }
    });
  }

  private lateLegCooldownMs(): number {
    return this.cfg.lateLegCooldownMs ?? LATE_LEG_COOLDOWN_FACTOR * (this.cfg.legClaimTimeoutMs ?? DEFAULT_LEG_CLAIM_TIMEOUT_MS);
  }

  /**
   * participants.create with a hard deadline so a hung request cannot hold the role lock. If the
   * request completes after the deadline, the leg it created is hung up.
   */
  private async createParticipant(
    session: Session,
    role: LegRole,
    conferenceSid: string,
    opts: ParticipantListInstanceCreateOptions,
  ): Promise<string> {
    const ms = this.cfg.createTimeoutMs ?? DEFAULT_CREATE_TIMEOUT_MS;
    const request = this.api().conferences(conferenceSid).participants.create(opts);
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new CreateTimeoutError(ms)), ms);
      timer.unref();
    });
    try {
      const leg = await Promise.race([request, deadline]);
      return leg.callSid;
    } catch (err) {
      if (err instanceof CreateTimeoutError) {
        request.then(
          (late) => {
            console.warn(`[orch ${session.id}] late ${role} participants.create returned ${late.callSid}; hanging it up`);
            void this.hangUpLeg(session, late.callSid, role);
          },
          () => undefined, // already reported as a timeout
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private async waitForClaim(claimed: Promise<string | undefined>): Promise<string | undefined | "timeout"> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), this.cfg.legClaimTimeoutMs ?? DEFAULT_LEG_CLAIM_TIMEOUT_MS);
      timer.unref();
    });
    try {
      return await Promise.race([claimed, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Hang up one leg and forget its CallSid so a late webhook cannot attach it to anything. */
  private async hangUpLeg(session: Session, callSid: string, role: LegRole): Promise<void> {
    this.store.detachCallSid(callSid);
    try {
      await this.api().calls(callSid).update({ status: "completed" });
    } catch (err) {
      if (isNotFound(err)) console.log(`[orch ${session.id}] ${role} leg ${callSid} already gone (20404)`);
      else printTwilioError(`[orch ${session.id}] hanging up ${role} leg ${callSid} failed`, err);
    }
  }

  /** The session ended while a leg was being created: hang that leg up and make sure the conference is closed. */
  private async hangUpOrphan(session: Session, callSid: string, role: LegRole): Promise<void> {
    console.warn(`[orch ${session.id}] session ended while adding ${role}; hanging up ${callSid}`);
    await this.hangUpLeg(session, callSid, role);
    await this.completeConference(session);
  }

  /**
   * Run `fn` holding the role lock. `hold(ms, then)` keeps the lock after `fn` returns for `ms`
   * more, then runs `then` and releases it (fn's caller is not delayed).
   */
  private async withRoleLock<T>(
    role: LegRole,
    fn: (hold: (ms: number, then: () => void) => void) => Promise<T>,
  ): Promise<T> {
    const previous = this.locks[role];
    let release: () => void = () => undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.locks[role] = previous.then(() => current);
    await previous;
    let held: { ms: number; then: () => void } | undefined;
    try {
      return await fn((ms, then) => {
        held = { ms, then };
      });
    } finally {
      if (held) {
        const { ms, then } = held;
        const timer = setTimeout(() => {
          then();
          release();
        }, ms);
        timer.unref();
      } else {
        release();
      }
    }
  }

  private appTarget(appSid: string, session: Session): string {
    return this.cfg.appLegSessionParam ? `app:${appSid}?sessionId=${session.id}` : `app:${appSid}`;
  }

  /** Ends the session's conference (all legs hang up). Idempotent. */
  async endConference(session: Session, reason: string): Promise<void> {
    if (session.status === "ended") return;
    this.store.end(session.id);
    this.clearBackstop(session.id);
    this.clearRecap(session.id);
    console.log(`[orch ${session.id}] ending conference (${reason})`);
    await this.completeConference(session);
  }

  private async completeConference(session: Session): Promise<void> {
    if (!session.conferenceSid) return;
    try {
      await this.api().conferences(session.conferenceSid).update({ status: "completed" });
    } catch (err) {
      if (isNotFound(err)) console.log(`[orch ${session.id}] conference ${session.conferenceSid} already ended (20404)`);
      else printTwilioError(`[orch ${session.id}] ending conference failed`, err);
    }
  }

  markEnded(session: Session): void {
    this.store.end(session.id);
    this.clearBackstop(session.id);
    this.clearRecap(session.id);
  }

  private clearRecap(sessionId: string): void {
    const timer = this.recapTimers.get(sessionId);
    if (timer) clearTimeout(timer);
    this.recapTimers.delete(sessionId);
    this.recapping.delete(sessionId);
  }

  /** Server-side backstop in addition to Twilio's per-leg timeLimit. */
  private armBackstop(session: Session): void {
    this.clearBackstop(session.id);
    const timer = setTimeout(() => void this.endConference(session, "time-limit"), this.cfg.timeLimitSec * 1000);
    timer.unref();
    this.backstops.set(session.id, timer);
  }

  private clearBackstop(sessionId: string): void {
    const timer = this.backstops.get(sessionId);
    if (timer) clearTimeout(timer);
    this.backstops.delete(sessionId);
  }
}
