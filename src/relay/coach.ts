import type { WebSocket } from "ws";
import { logRelayHearing } from "../log.js";
import { playbookStrings } from "../playbooks/index.js";
import type { SessionStore } from "../session/store.js";
import { legRefusal, parseRelayMessage, sendText, setupSessionId } from "./protocol.js";

interface CoachSocket {
  ws: WebSocket;
  /** CallSid of the coach leg from `setup` (absent only for sockets without one). */
  callSid?: string;
}

/**
 * Tracks the coach relay socket per session. The coach leg hears every party mixed together
 * (spike finding), so its `prompt` messages are ignored: it is a whisper-only TTS channel.
 * One socket per session: a newer socket replaces (and closes) the previous one.
 */
export class CoachHub {
  private readonly sockets = new Map<string, CoachSocket>();

  constructor(private readonly store: SessionStore) {}

  register(sessionId: string, ws: WebSocket, callSid?: string): void {
    const previous = this.sockets.get(sessionId);
    if (previous && previous.ws !== ws) {
      console.warn(`[coach ${sessionId}] replacing previous coach socket${previous.callSid ? ` (${previous.callSid})` : ""}`);
      previous.ws.close();
    }
    this.sockets.set(sessionId, callSid ? { ws, callSid } : { ws });
    ws.on("close", () => {
      if (this.sockets.get(sessionId)?.ws === ws) this.sockets.delete(sessionId);
    });
  }

  has(sessionId: string): boolean {
    return this.sockets.has(sessionId);
  }

  /** Whisper to the caller only. Non-interruptible so conference audio cannot cut it off. */
  whisper(sessionId: string, text: string): boolean {
    if (!this.send(sessionId, text)) return false;
    this.store.addLine(sessionId, "coach", text);
    console.log(`[coach ${sessionId}] whisper: ${text}`);
    return true;
  }

  /**
   * End-of-call recap (M4) on the coach leg. Not added to the transcript, and its text (which
   * carries the receipt code) is not logged.
   */
  recap(sessionId: string, text: string): boolean {
    if (!this.send(sessionId, text)) return false;
    console.log(`[coach ${sessionId}] recap spoken (${text.split(/\s+/).length} words)`);
    return true;
  }

  private send(sessionId: string, text: string): boolean {
    const entry = this.sockets.get(sessionId);
    if (entry?.callSid && !this.store.ownsCallSid(sessionId, entry.callSid)) {
      // The orchestrator hung this coach leg up after it connected: drop its socket.
      console.warn(`[coach ${sessionId}] coach leg ${entry.callSid} no longer claimed; closing its socket`);
      this.sockets.delete(sessionId);
      entry.ws.close();
      return false;
    }
    if (!entry || entry.ws.readyState !== entry.ws.OPEN) {
      console.warn(`[coach ${sessionId}] no coach socket; whisper dropped`);
      return false;
    }
    sendText(entry.ws, text, { interruptible: false });
    return true;
  }
}

export function handleCoach(ws: WebSocket, store: SessionStore, hub: CoachHub, boundSessionId?: string): void {
  let sessionId: string | undefined;
  ws.on("message", (raw) => {
    const msg = parseRelayMessage(raw);
    if (!msg) return;
    if (msg.type === "setup") {
      const session = store.get(setupSessionId(msg, boundSessionId));
      if (!session) {
        console.error("[coach] setup for unknown session");
        return;
      }
      const refusal = legRefusal(store, session.id, msg);
      if (refusal) {
        console.warn(`[coach ${session.id}] relay refused: ${refusal}`);
        ws.close();
        return;
      }
      sessionId = session.id;
      const callSid = (msg as { callSid?: unknown }).callSid;
      hub.register(session.id, ws, typeof callSid === "string" && callSid ? callSid : undefined);
      // Greeting (welcomeGreeting) is already spoken by Twilio; log it to the transcript.
      store.addLine(session.id, "coach", playbookStrings(session.playbookId, session.language).coach.greeting);
      console.log(`[coach ${session.id}] connected`);
      return;
    }
    if (msg.type === "error") {
      console.error(`[coach] relay error: ${String((msg as { description?: unknown }).description ?? "")}`);
    }
    // prompt / interrupt / dtmf: not acted on (mixed audio, no speaker labels). LOG_TRANSCRIPT=1
    // logs them, to see what the coach leg actually hears.
    if (sessionId) logRelayHearing(`coach ${sessionId}`, msg);
  });
}
