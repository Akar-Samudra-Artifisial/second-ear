import type { RawData, WebSocket } from "ws";

/** Subset of ConversationRelay -> server messages used by Second Ear. */
export type RelayInbound =
  | { type: "setup"; callSid?: string; from?: string; to?: string; customParameters?: Record<string, string> }
  | { type: "prompt"; voicePrompt?: string; lang?: string; last?: boolean }
  | { type: "interrupt"; utteranceUntilInterrupt?: string }
  | { type: "dtmf"; digit?: string }
  | { type: "error"; description?: string }
  | { type: string; [key: string]: unknown };

export function parseRelayMessage(raw: RawData): RelayInbound | undefined {
  try {
    const value: unknown = JSON.parse(raw.toString());
    if (typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string") {
      return value as RelayInbound;
    }
  } catch {
    // fall through
  }
  return undefined;
}

/**
 * Session named by a `setup` message. When the socket was authenticated for a session at upgrade
 * time (`bound`), a setup naming a different session is rejected.
 */
export function setupSessionId(msg: RelayInbound, bound: string | undefined): string | undefined {
  const params = (msg as { customParameters?: Record<string, string> }).customParameters;
  const claimed = params?.sessionId;
  if (bound && claimed && claimed !== bound) return undefined;
  return bound ?? claimed;
}

/** Store surface needed to check that a relay socket belongs to a claimed, live leg. */
export interface LegOwnership {
  isRetired(callSid: string | undefined): boolean;
  ownsCallSid(sessionId: string, callSid: string | undefined): boolean;
}

/**
 * Why a TwiML App leg's relay `setup` must be refused, or undefined when it may proceed: its CallSid
 * was hung up by the orchestrator, or is not the leg claimed for this session. A setup without a
 * callSid (Twilio always sends one) is only accepted because the upgrade was already authenticated.
 */
export function legRefusal(store: LegOwnership, sessionId: string, msg: RelayInbound): string | undefined {
  const callSid = (msg as { callSid?: unknown }).callSid;
  if (typeof callSid !== "string" || !callSid) return undefined;
  if (store.isRetired(callSid)) return `leg ${callSid} was hung up`;
  if (!store.ownsCallSid(sessionId, callSid)) return `leg ${callSid} is not claimed by this session`;
  return undefined;
}

export function sendText(ws: WebSocket, token: string, opts: { interruptible?: boolean } = {}): void {
  const message: Record<string, unknown> = { type: "text", token, last: true };
  if (opts.interruptible === false) {
    message.interruptible = false;
    message.preemptible = false;
  }
  ws.send(JSON.stringify(message));
}

export function sendEnd(ws: WebSocket, handoffData?: string): void {
  ws.send(JSON.stringify(handoffData ? { type: "end", handoffData } : { type: "end" }));
}

/** Rough TTS duration so a whisper/hangup is not scheduled on top of speech. */
export function speechDurationMs(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1_200, words * 380 + 400);
}
