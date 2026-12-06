import type { Ledger } from "../coach/ledger.js";
import type { TacticCode } from "../playbooks/types.js";

export type SessionMode = "demo" | "real";

/** Spoken language of a session. Judges use en-US; Indonesian callers get id-ID. */
export type Language = "en-US" | "id-ID";

export const LANGUAGES: readonly Language[] = ["en-US", "id-ID"];

export function isLanguage(value: unknown): value is Language {
  return typeof value === "string" && (LANGUAGES as readonly string[]).includes(value);
}

/** Pick the session language: FORCE_LANGUAGE wins, then +62 caller ID -> id-ID, else en-US. */
export function languageForCaller(callerNumber: string | undefined, forced?: string): Language {
  if (isLanguage(forced)) return forced;
  return callerNumber?.trim().startsWith("+62") ? "id-ID" : "en-US";
}

export type SessionStatus = "intake" | "connecting" | "live" | "ended";

export type Speaker = "user" | "opponent" | "coach";

export interface TranscriptLine {
  speaker: Speaker;
  text: string;
  at: number;
  /** Retention tactic the coach detected in this opponent line (for the receipt). */
  tactic?: TacticCode;
}

export interface Session {
  id: string;
  mode: SessionMode;
  playbookId: string;
  language: Language;
  /** Raw caller number (never log it unmasked). */
  callerNumber: string;
  /** How the caller reached us (cost estimate); unset = phone network. */
  channel?: "pstn" | "browser";
  goal?: string;
  status: SessionStatus;
  userCallSid?: string;
  conferenceSid?: string;
  /** Participant CallSids (from participants.create): used for hangup / participant operations. */
  opponentCallSid?: string;
  coachCallSid?: string;
  /** CallSids of the TwiML App webhooks that claimed each leg (relay sockets run on these). */
  opponentAppCallSid?: string;
  coachAppCallSid?: string;
  /** True once opponent + coach have been requested (guards against duplicate join events). */
  participantsRequested: boolean;
  transcript: TranscriptLine[];
  /** Live fact ledger of the coach (set by the mock relay; read by the recap/receipt). */
  ledger?: Ledger;
  /** Receipt code once the recap was built (one receipt per session). */
  receiptCode?: string;
  createdAt: number;
  endedAt?: number;
}

/** Payload the intake relay sends in `{type:"end", handoffData}` (JSON-encoded string). */
export interface HandoffData {
  sessionId: string;
  mode: SessionMode;
  goal: string;
}

export const CONFERENCE_PREFIX = "se-";

export function conferenceNameFor(sessionId: string): string {
  return `${CONFERENCE_PREFIX}${sessionId}`;
}

export function sessionIdFromConferenceName(name: string | undefined): string | undefined {
  if (!name?.startsWith(CONFERENCE_PREFIX)) return undefined;
  return name.slice(CONFERENCE_PREFIX.length);
}
