import type { Priority } from "./engine.js";

/** Wait this long after the caller stopped speaking before whispering. */
export const USER_PAUSE_MS = 700;
/** A whisper not delivered this long after it became due is dropped (maximum age, also when carried). */
export const STALE_MS = 6_000;
/** Minimum gap between whispers, except priority 1. */
export const COOLDOWN_MS = 8_000;
/** "Caller speaking" without a matching stop is released after this long (lost/empty prompt). */
export const MAX_USER_SPEECH_MS = 4_000;

export type ScheduleOutcome = { status: "sent" } | { status: "dropped"; reason: string };

export interface WhisperOffer {
  text: string;
  priority: Priority;
  /** When the whisper becomes due (end of the opponent's speech). Default: now. */
  readyAt?: number;
  /** Called once delivered. */
  onSent?: () => void;
  /** Called once with the final outcome of this offer (sent or dropped). */
  onDone?: (outcome: ScheduleOutcome) => void;
}

export interface SchedulerOptions {
  /** Delivers the whisper; false = could not be sent (counts as dropped). */
  deliver: (text: string) => boolean;
  onOutcome?: (turn: number, text: string, outcome: ScheduleOutcome) => void;
  /** A whisper for `turn` was not sent yet when opponent turn `toTurn` started: it waits for the next pause. */
  onCarry?: (turn: number, toTurn: number) => void;
  now?: () => number;
  pauseMs?: number;
  staleMs?: number;
  cooldownMs?: number;
  maxUserSpeechMs?: number;
}

interface Pending extends Required<Omit<WhisperOffer, "onSent" | "onDone">> {
  turn: number;
  /** Not before this (readyAt, or the end of a later opponent line it was carried over). */
  dueAt: number;
  onSent?: () => void;
  onDone?: (outcome: ScheduleOutcome) => void;
}

/**
 * Decides WHEN a coach whisper is spoken (the engine decides WHAT):
 * - never before the first opponent turn, at most one per turn, at most one pending (the newest wins);
 * - never while the caller is speaking: held until a {@link USER_PAUSE_MS} pause;
 * - due when the opponent finished speaking, or as soon as the caller spoke after that line
 *   (they talked over it or answered it, so it is over even if the TTS estimate says otherwise);
 * - the opponent speaking again does not drop it right away: it is carried and held until the coach
 *   decided on the newer line. A whisper for that line replaces it, silence drops it, a failed
 *   decision lets it go at the pause after the newer line. So an old tip never goes out while a
 *   newer decision is still running, and a newer whisper is never lost to a carried one's cooldown;
 * - dropped when older than {@link STALE_MS} after it was first due;
 * - {@link COOLDOWN_MS} between whispers unless priority 1;
 * - nothing is scheduled or sent after {@link dispose}.
 */
export class WhisperScheduler {
  private turn = 0;
  /** Newest opponent turn the coach has decided on (offer or {@link skip}). */
  private decidedTurn = 0;
  private disposed = false;
  /** Estimated end of the current opponent line. */
  private turnEndsAt = Number.NEGATIVE_INFINITY;
  /** The caller spoke (interrupt or prompt) since the current opponent line started. */
  private callerSinceTurn = false;
  private lastSentTurn = 0;
  private lastSentAt = Number.NEGATIVE_INFINITY;
  private userSpeaking = false;
  private userQuietSince = Number.NEGATIVE_INFINITY;
  private pending: Pending | undefined;
  private timer: NodeJS.Timeout | undefined;
  private userTimer: NodeJS.Timeout | undefined;

  constructor(private readonly opts: SchedulerOptions) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /**
   * An opponent turn started; its speech (TTS estimate) ends at `endsAt`. Returns its number.
   * A whisper still pending for an older turn is carried: held until this turn is decided, never
   * before `endsAt`.
   */
  opponentSpoke(endsAt: number): number {
    if (this.disposed) return this.turn;
    this.turn += 1;
    this.turnEndsAt = endsAt;
    this.callerSinceTurn = false;
    const p = this.pending;
    if (p) {
      p.dueAt = Math.max(p.dueAt, this.turnEndsAt);
      this.opts.onCarry?.(p.turn, this.turn);
      this.attempt();
    }
    return this.turn;
  }

  /** The caller started talking; released by {@link userStopped} or after {@link MAX_USER_SPEECH_MS}. */
  userStarted(): void {
    if (this.disposed) return;
    this.userSpeaking = true;
    this.callerSinceTurn = true;
    this.clearUserTimer();
    this.userTimer = setTimeout(() => {
      this.userTimer = undefined;
      this.userStopped();
    }, this.opts.maxUserSpeechMs ?? MAX_USER_SPEECH_MS);
  }

  userStopped(): void {
    if (this.disposed) return;
    this.clearUserTimer();
    this.userSpeaking = false;
    this.callerSinceTurn = true;
    this.userQuietSince = this.now();
    if (this.pending) this.attempt();
  }

  offer(turn: number, offer: WhisperOffer): void {
    const readyAt = offer.readyAt ?? this.now();
    const p: Pending = {
      turn,
      text: offer.text,
      priority: offer.priority,
      readyAt,
      // Decided after the opponent spoke again: not before that newer line ended.
      dueAt: turn < this.turn ? Math.max(readyAt, this.turnEndsAt) : readyAt,
      ...(offer.onSent ? { onSent: offer.onSent } : {}),
      ...(offer.onDone ? { onDone: offer.onDone } : {}),
    };
    if (this.disposed) return this.report(p, { status: "dropped", reason: "disposed" });
    if (turn < 1) return this.report(p, { status: "dropped", reason: "before the first opponent turn" });
    if (turn > this.turn) return this.report(p, { status: "dropped", reason: "unknown opponent turn" });
    if (this.lastSentTurn === turn) return this.report(p, { status: "dropped", reason: "already whispered this turn" });
    if (this.lastSentTurn > turn) return this.report(p, { status: "dropped", reason: "superseded (a newer whisper was sent)" });
    if (this.pending && this.pending.turn > turn) {
      return this.report(p, { status: "dropped", reason: "superseded (a newer whisper is pending)" });
    }
    if (this.decidedTurn > turn) return this.report(p, { status: "dropped", reason: "superseded (a newer turn was decided)" });
    this.decidedTurn = turn;
    if (this.pending) this.drop(this.pending, "replaced by a newer whisper");
    if (turn < this.turn) this.opts.onCarry?.(turn, this.turn);
    this.pending = p;
    this.attempt();
  }

  /**
   * The coach decided on `turn` without a whisper. `silence`: a carried whisper of an older turn is
   * dropped (the coach chose not to speak about the newer line). `failed`: no new information, the
   * carried whisper may go out at the pause after the newer line.
   */
  skip(turn: number, why: "silence" | "failed"): void {
    if (this.disposed || turn <= this.decidedTurn) return;
    this.decidedTurn = turn;
    const p = this.pending;
    if (!p || p.turn >= turn) return;
    if (why === "silence") this.drop(p, "superseded by silence");
    else this.attempt();
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.clearUserTimer();
    const p = this.pending;
    this.pending = undefined;
    if (p) this.report(p, { status: "dropped", reason: "disposed" });
  }

  private clearUserTimer(): void {
    if (this.userTimer) clearTimeout(this.userTimer);
    this.userTimer = undefined;
  }

  private attempt(): void {
    this.clearTimer();
    const p = this.pending;
    if (!p) return;
    const now = this.now();
    const staleMs = this.opts.staleMs ?? STALE_MS;
    if (now - p.readyAt > staleMs) return this.drop(p, `stale (not delivered within ${staleMs} ms)`);
    const deadline = p.readyAt + staleMs - now + 1;
    // Carried: hold until the newer line is decided (offer replaces it, skip drops/releases it).
    if (p.turn < this.turn && this.decidedTurn < this.turn) return this.wait(deadline);
    // The caller spoke after the current opponent line started: that line is over.
    const dueAt = this.callerSinceTurn ? Math.min(p.dueAt, now) : p.dueAt;
    if (now < dueAt) return this.wait(dueAt - now);
    const cooldownMs = this.opts.cooldownMs ?? COOLDOWN_MS;
    if (p.priority !== 1 && now - this.lastSentAt < cooldownMs) {
      return this.drop(p, `cooldown (${now - this.lastSentAt} ms since last whisper)`);
    }
    // Caller speaking: wait for userStopped(); the deadline timer drops it if they never pause.
    if (this.userSpeaking) return this.wait(deadline);
    const quietFor = now - this.userQuietSince;
    const pauseMs = this.opts.pauseMs ?? USER_PAUSE_MS;
    if (quietFor < pauseMs) return this.wait(Math.min(pauseMs - quietFor, deadline));
    this.pending = undefined;
    if (!this.opts.deliver(p.text)) return this.report(p, { status: "dropped", reason: "delivery failed" });
    this.lastSentTurn = p.turn;
    this.lastSentAt = now;
    p.onSent?.();
    this.report(p, { status: "sent" });
  }

  private wait(ms: number): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.attempt();
    }, Math.max(0, ms));
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private drop(p: Pending, reason: string): void {
    if (this.pending === p) {
      this.pending = undefined;
      this.clearTimer();
    }
    this.report(p, { status: "dropped", reason });
  }

  private report(p: Pending, outcome: ScheduleOutcome): void {
    this.opts.onOutcome?.(p.turn, p.text, outcome);
    p.onDone?.(outcome);
  }
}
