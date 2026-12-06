import { pickWhisper } from "./index.js";
import type { PlaybookStrings } from "./types.js";

/** Opponent turns that must pass before the same whisper may be sent again. */
export const MIN_REPEAT_GAP_TURNS = 3;

export type WhisperDecision = { send: true; text: string } | { send: false; reason: string };

/**
 * Keeps the rule-based (M1) coach from nagging, per session:
 * - at most one whisper per opponent turn, and a whisper that is due after the opponent already
 *   spoke again is dropped (stale), so two whispers never go out back to back;
 * - the same whisper is not repeated within {@link MIN_REPEAT_GAP_TURNS} opponent turns;
 * - after the goal was reached / the opponent says goodbye (`coach.doneWhen`), the generic default
 *   whisper ("ask for a confirmation number") is no longer sent.
 */
export class WhisperPolicy {
  private turn = 0;
  private lastWhisperTurn = 0;
  private done = false;
  private readonly sentAt = new Map<string, number>();

  constructor(private readonly strings: PlaybookStrings) {}

  /** Record an opponent line; returns its turn number (pass it to {@link decide} when due). */
  opponentSpoke(text: string): number {
    this.turn += 1;
    if (this.strings.coach.doneWhen.test(text)) this.done = true;
    return this.turn;
  }

  /**
   * Whisper for the opponent line of `turn` (with text `text`), or why none is sent. Call
   * {@link markSent} once it was actually delivered.
   */
  decide(turn: number, text: string): WhisperDecision {
    if (turn !== this.turn) return { send: false, reason: "stale (opponent spoke again)" };
    if (this.lastWhisperTurn === turn) return { send: false, reason: "already whispered this turn" };
    const candidate = pickWhisper(this.strings, text);
    if (this.done && candidate === this.strings.coach.defaultWhisper) {
      return { send: false, reason: "goal reached; default tip suppressed" };
    }
    const previous = this.sentAt.get(candidate);
    if (previous !== undefined && turn - previous < MIN_REPEAT_GAP_TURNS) {
      return { send: false, reason: `same tip ${turn - previous} turn(s) ago` };
    }
    return { send: true, text: candidate };
  }

  markSent(turn: number, text: string): void {
    this.lastWhisperTurn = turn;
    this.sentAt.set(text, turn);
  }
}
