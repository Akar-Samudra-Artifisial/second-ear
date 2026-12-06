const PHONE_LIKE = /^\+?[\d\s().-]+$/;

/**
 * Debug only: `LOG_TRANSCRIPT=1` logs what each ConversationRelay leg heard (caller speech = PII).
 * Read on every call so it can be toggled without code changes; default off.
 */
export function transcriptLogEnabled(): boolean {
  return process.env.LOG_TRANSCRIPT === "1";
}

/** Log a relay `prompt` / `interrupt` message of `leg` when {@link transcriptLogEnabled}. */
export function logRelayHearing(leg: string, msg: { type: string; [key: string]: unknown }): void {
  if (!transcriptLogEnabled()) return;
  if (msg.type === "prompt") {
    const last = msg.last === false ? " (partial)" : "";
    console.log(`[${leg}] heard${last}: ${String(msg.voicePrompt ?? "")}`);
  } else if (msg.type === "interrupt") {
    console.log(`[${leg}] interrupt; spoken until: ${String(msg.utteranceUntilInterrupt ?? "")}`);
  }
}

/**
 * Mask a phone number for logs: always `***` + the last 2–4 digits, whatever its length
 * (+6281234567890 -> ***7890, 12345 -> ***45). Values that are not phone numbers
 * (anonymous, client:alice, app:AP…) pass through unchanged.
 */
export function maskPhone(value: string | undefined): string {
  if (!value) return "-";
  const trimmed = value.trim();
  if (!PHONE_LIKE.test(trimmed)) return trimmed;
  const digits = trimmed.replace(/\D/g, "");
  const keep = digits.length >= 7 ? 4 : digits.length >= 4 ? 2 : 0;
  return `***${keep ? digits.slice(-keep) : ""}`;
}

const PHONE_KEYS = new Set(["From", "To", "Caller", "Called", "ForwardedFrom", "from", "to"]);

/** Shallow copy of a Twilio webhook body with phone-number fields masked. */
export function maskBody(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    out[key] = PHONE_KEYS.has(key) && typeof value === "string" ? maskPhone(value) : value;
  }
  return out;
}

/** Field names + value lengths only (for bodies that may contain user speech such as HandoffData). */
export function describeBody(body: Record<string, unknown>): string {
  return Object.entries(body)
    .map(([key, value]) => `${key}(${typeof value === "string" ? value.length : typeof value})`)
    .join(" ");
}
