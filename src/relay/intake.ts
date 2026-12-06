import type { WebSocket } from "ws";
import { playbookStrings } from "../playbooks/index.js";
import { encodeHandoff } from "../session/handoff.js";
import type { SessionStore } from "../session/store.js";
import type { Session } from "../session/types.js";
import { parseRelayMessage, sendEnd, setupSessionId } from "./protocol.js";

const INTAKE_TIMEOUT_MS = 45_000;
const MIN_GOAL_CHARS = 4;

/**
 * M1 intake (deterministic): the welcome greeting asks for the goal; the first real utterance
 * becomes the goal, then we end the relay with handoffData so <Connect action> moves the caller
 * into the conference. The "connecting" line is spoken by <Say> in /twiml/after-intake so it is
 * never cut off by the end of the relay session.
 */
export function handleIntake(ws: WebSocket, store: SessionStore, boundSessionId?: string): void {
  let session: Session | undefined;
  let done = false;

  const finish = (goal: string | undefined): void => {
    if (done || !session) return;
    done = true;
    clearTimeout(timer);
    const strings = playbookStrings(session.playbookId, session.language);
    session.goal = goal && goal.length >= MIN_GOAL_CHARS ? goal : strings.intake.defaultGoal;
    store.addLine(session.id, "user", session.goal);
    sendEnd(ws, encodeHandoff({ sessionId: session.id, mode: session.mode, goal: session.goal }));
    console.log(`[intake ${session.id}] handoff sent (mode=${session.mode}, lang=${session.language})`);
  };

  const timer = setTimeout(() => finish(undefined), INTAKE_TIMEOUT_MS);

  ws.on("message", (raw) => {
    const msg = parseRelayMessage(raw);
    if (!msg) {
      console.error("[intake] ignoring non-JSON relay message");
      return;
    }
    if (msg.type === "setup") {
      session =
        store.get(setupSessionId(msg, boundSessionId)) ??
        (boundSessionId ? undefined : store.byCallSid((msg as { callSid?: string }).callSid));
      if (!session) {
        console.error("[intake] setup for unknown session; ending relay");
        done = true;
        clearTimeout(timer);
        sendEnd(ws);
      }
      return;
    }
    if (msg.type === "prompt") {
      const text = String((msg as { voicePrompt?: unknown }).voicePrompt ?? "").trim();
      if (text.length >= MIN_GOAL_CHARS) finish(text);
      return;
    }
    if (msg.type === "error") {
      console.error(`[intake] relay error: ${String((msg as { description?: unknown }).description ?? "")}`);
    }
  });

  ws.on("close", () => clearTimeout(timer));
}
