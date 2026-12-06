import { SESSION_ID_PATTERN } from "./store.js";
import type { HandoffData } from "./types.js";

const MAX_GOAL_LENGTH = 300;

export function encodeHandoff(data: HandoffData): string {
  return JSON.stringify(data);
}

/**
 * Defensive parse of the `HandoffData` field Twilio posts to the <Connect action> URL.
 * Returns undefined for anything missing or malformed; the caller falls back to ?sessionId / CallSid.
 */
export function parseHandoff(raw: unknown): HandoffData | undefined {
  if (typeof raw !== "string" || raw.trim() === "") return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.sessionId !== "string" || !SESSION_ID_PATTERN.test(v.sessionId)) return undefined;
  const mode = v.mode === "real" ? "real" : "demo";
  const goal = typeof v.goal === "string" ? v.goal.trim().slice(0, MAX_GOAL_LENGTH) : "";
  return { sessionId: v.sessionId, mode, goal };
}
