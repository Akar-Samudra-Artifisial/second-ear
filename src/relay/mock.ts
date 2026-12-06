import type { WebSocket } from "ws";
import { optionalEnv } from "../config.js";
import type { ChatTurn, LlmClient } from "../llm/anthropic.js";
import { logRelayHearing, transcriptLogEnabled } from "../log.js";
import { getPlaybook, nextFallbackLine, playbookStrings } from "../playbooks/index.js";
import { CoachEngine, type CoachLine, type CoachLlm } from "../coach/engine.js";
import { WhisperScheduler } from "../coach/scheduler.js";
import type { SessionStore } from "../session/store.js";
import type { Session, TranscriptLine } from "../session/types.js";

/** Labelled transcript for the coach (the intake goal line is not part of the call). */
function coachLines(session: Session): CoachLine[] {
  const firstOpponent = session.transcript.findIndex((line) => line.speaker === "opponent");
  return session.transcript.slice(Math.max(0, firstOpponent)).map((line) => ({ speaker: line.speaker, text: line.text }));
}
import type { CoachHub } from "./coach.js";
import { legRefusal, parseRelayMessage, sendEnd, sendText, setupSessionId, speechDurationMs } from "./protocol.js";

function msFromEnv(name: string, fallback: number): number {
  const ms = Number(optionalEnv(name));
  return Number.isFinite(ms) && ms > 0 ? ms : fallback;
}

/**
 * Dana's reply deadline (`MOCK_REPLY_DEADLINE_MS`, default 4000 ms after the caller finished): if
 * the LLM has not answered by then, Dana says the playbook's short `fillerLine` and the LLM reply
 * follows as soon as it arrives.
 */
export const MOCK_REPLY_DEADLINE_MS = msFromEnv("MOCK_REPLY_DEADLINE_MS", 4_000);
/**
 * Hard limit (`MOCK_REPLY_GIVE_UP_MS`, default 7500 ms): the LLM call is aborted and the scripted
 * fallback line is spoken instead, so the worst silence after the filler stays a few seconds.
 */
export const MOCK_REPLY_GIVE_UP_MS = Math.max(MOCK_REPLY_DEADLINE_MS, msFromEnv("MOCK_REPLY_GIVE_UP_MS", 7_500));

/** Pause after the goodbye before the relay ends. */
const CLOSE_GRACE_MS = 1_500;
/** A pending closing whisper may delay the end by at most this much. */
export const MAX_END_EXTRA_MS = 8_000;

/** TTS estimate of a whisper (~350 ms/word plus a short tail). */
export function whisperDurationMs(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length * 350 + 500;
}

/** Error name plus HTTP status when present (e.g. `RateLimitError 429`), never its message. */
function errorKind(err: unknown): string {
  if (!(err instanceof Error)) return typeof err;
  const status = (err as { status?: unknown }).status;
  return typeof status === "number" ? `${err.name} ${status}` : err.name;
}

/** Conversation so far from the mock opponent's point of view (user = caller). */
function historyFor(session: Session): ChatTurn[] {
  const turns: ChatTurn[] = [];
  for (const line of session.transcript) {
    if (line.speaker === "coach") continue;
    const role = line.speaker === "opponent" ? "assistant" : "user";
    const last = turns.at(-1);
    if (last?.role === role) last.content += ` ${line.text}`;
    else turns.push({ role, content: line.text });
  }
  // Anthropic requires the first message to be from the user.
  while (turns[0]?.role === "assistant") turns.shift();
  return turns;
}

/**
 * Demo-mode counterpart ("Dana from FlexFit Retention"). Its own text is known to the server, so
 * after each line it schedules a coach whisper for the caller (no extra STT needed). The relay
 * `prompt` is what the caller said.
 */
export function handleMock(
  ws: WebSocket,
  store: SessionStore,
  hub: CoachHub,
  llm: LlmClient | undefined,
  boundSessionId?: string,
  coachLlm?: CoachLlm,
): void {
  let session: Session | undefined;
  let engine: CoachEngine | undefined;
  let scheduler: WhisperScheduler | undefined;
  let opponentTurns = 0;
  let queue: Promise<void> = Promise.resolve();
  const timers = new Set<NodeJS.Timeout>();
  /** When Dana's queued speech (TTS estimate) ends; a line sent earlier starts after it. */
  let speakingUntil = 0;
  /** Aborts the in-flight LLM reply when the relay closes. */
  let pendingReply: AbortController | undefined;
  /** Set when the relay socket closed: nothing is spoken, recorded, coached or scheduled after it. */
  let closed = false;

  /** Runs `fn` after `ms` unless cancelled (the returned function) or the relay closed. */
  const later = (ms: number, fn: () => void): (() => void) => {
    if (closed) return () => undefined;
    const t = setTimeout(() => {
      timers.delete(t);
      if (!closed) fn();
    }, ms);
    timers.add(t);
    return () => {
      clearTimeout(t);
      timers.delete(t);
    };
  };

  /** Sends a Dana line and records it; returns when its (estimated) speech ends. */
  const say = (s: Session, text: string): { line: TranscriptLine | undefined; endsAt: number } => {
    if (closed) return { line: undefined, endsAt: speakingUntil };
    sendText(ws, text);
    const line = store.addLine(s.id, "opponent", text);
    speakingUntil = Math.max(Date.now(), speakingUntil) + speechDurationMs(text);
    return { line, endsAt: speakingUntil };
  };

  /**
   * Coach the opponent line: the engine decides right away (its LLM call overlaps Dana's speech),
   * the scheduler speaks the whisper once Dana finished and the caller is not talking.
   */
  const coachAfter = (s: Session, readyAt: number, line?: TranscriptLine): Promise<string | undefined> => {
    const e = engine;
    const sch = scheduler;
    if (!e || !sch) return Promise.resolve(undefined);
    const turn = sch.opponentSpoke(readyAt);
    return e
      .decide(coachLines(s))
      .then((decision) => {
        const tactic = decision.tactic ? ` tactic=${decision.tactic}` : "";
        // The receipt timeline shows which tactic each Dana line used.
        if (decision.tactic && line) line.tactic ??= decision.tactic;
        console.log(
          `[coach ${s.id}] decision turn ${turn}: ${decision.action} (${decision.source}, ${decision.latencyMs} ms, p${decision.priority}${tactic})${decision.reason ? ` ${decision.reason}` : ""}`,
        );
        if (decision.action !== "whisper") {
          sch.skip(turn, "silence");
          return undefined;
        }
        // The relay closed while the coach was deciding: nothing is scheduled any more.
        if (closed) return undefined;
        return new Promise<string | undefined>((resolve) => {
          sch.offer(turn, {
            text: decision.text,
            priority: decision.priority,
            readyAt,
            onSent: () => e.markSent(decision),
            onDone: (outcome) => resolve(outcome.status === "sent" ? decision.text : undefined),
          });
        });
      })
      .catch((err: unknown) => {
        console.error(`[coach ${s.id}] decision failed: ${(err as Error).message}`);
        sch.skip(turn, "failed");
        return undefined;
      });
  };

  /** Speaks an opponent line; resolves with the coach whisper delivered for it (if any). */
  const speak = (text: string): Promise<string | undefined> => {
    if (!session || closed) return Promise.resolve(undefined);
    const s = session;
    const { line, endsAt } = say(s, text);
    if (transcriptLogEnabled()) console.log(`[mock ${s.id}] Dana: ${text}`);
    return coachAfter(s, endsAt, line);
  };

  /**
   * Dana's next line. The LLM gets {@link MOCK_REPLY_DEADLINE_MS} before the filler line is spoken
   * (once, not coached) and {@link MOCK_REPLY_GIVE_UP_MS} before it is aborted; on failure or
   * give-up the scripted fallback line is used. Logs one latency line per turn (no transcript text).
   */
  const nextReply = async (s: Session, turn: number): Promise<string> => {
    const strings = playbookStrings(s.playbookId, s.language);
    const scripted = (): string => {
      const said = s.transcript.filter((line) => line.speaker === "opponent").map((line) => line.text);
      return nextFallbackLine(strings, said);
    };
    if (!llm) {
      console.log(`[mock ${s.id}] reply turn ${turn}: script (no llm, 0 ms, filler=no)`);
      return scripted();
    }
    const started = Date.now();
    const abort = new AbortController();
    pendingReply = abort;
    let filler = false;
    // Only the error name/status is logged: SDK messages may echo request content.
    type Outcome = { kind: "llm"; text: string } | { kind: "error"; reason: string } | { kind: "timeout" };
    const outcome = await new Promise<Outcome>((resolve) => {
      let settled = false;
      const settle = (o: Outcome): void => {
        if (settled) return;
        settled = true;
        cancelFiller();
        cancelGiveUp();
        resolve(o);
      };
      const cancelFiller = later(MOCK_REPLY_DEADLINE_MS, () => {
        if (settled || s.status === "ended") return;
        filler = true;
        say(s, strings.opponent.fillerLine);
      });
      const cancelGiveUp = later(MOCK_REPLY_GIVE_UP_MS, () => {
        settle({ kind: "timeout" });
        abort.abort();
      });
      llm
        .reply({ system: strings.opponent.persona, history: historyFor(s), language: s.language, signal: abort.signal })
        .then(
          (text) => settle({ kind: "llm", text }),
          (err: unknown) => settle({ kind: "error", reason: errorKind(err) }),
        );
    });
    if (pendingReply === abort) pendingReply = undefined;
    const ms = Date.now() - started;
    const fill = `filler=${filler ? "yes" : "no"}`;
    if (outcome.kind === "llm") {
      console.log(`[mock ${s.id}] reply turn ${turn}: llm (${ms} ms, ${fill})`);
      return outcome.text;
    }
    if (closed) {
      console.log(`[mock ${s.id}] reply turn ${turn}: dropped (relay closed, ${ms} ms, ${fill})`);
      return scripted();
    }
    const why = outcome.kind === "timeout" ? `gave up after ${MOCK_REPLY_GIVE_UP_MS} ms` : `failed: ${outcome.reason}`;
    console.error(`[mock ${s.id}] reply turn ${turn}: script (llm ${why}, ${ms} ms, ${fill})`);
    return scripted();
  };

  /**
   * Speak the goodbye, then end the relay. If the coach whispers a closing checklist for it, the
   * end waits until that whisper was spoken (TTS estimate), at most {@link MAX_END_EXTRA_MS} longer.
   */
  const closeWith = (closing: string): void => {
    const started = Date.now();
    // A filler line still being spoken delays the goodbye.
    const base = Math.max(0, speakingUntil - started) + speechDurationMs(closing) + CLOSE_GRACE_MS;
    let ended = false;
    const end = (): void => {
      if (ended) return;
      ended = true;
      sendEnd(ws);
    };
    later(base + MAX_END_EXTRA_MS, end);
    void speak(closing).then((whisper) => {
      const elapsed = Date.now() - started;
      const endAt = whisper ? Math.max(base, elapsed + whisperDurationMs(whisper)) : base;
      later(Math.max(0, endAt - elapsed), end);
    });
  };

  const onUserSpoke = async (text: string): Promise<void> => {
    const s = session;
    if (!s || s.status === "ended" || closed) return;
    store.addLine(s.id, "user", text);
    const playbook = getPlaybook(s.playbookId);
    const closing = playbookStrings(s.playbookId, s.language).opponent.closingLine;
    opponentTurns += 1;
    if (opponentTurns > playbook.maxOpponentTurns) {
      closeWith(closing);
      return;
    }
    const reply = await nextReply(s, opponentTurns);
    if (closed) return;
    // Every scripted tactic is used up: wrap up instead of repeating the goodbye.
    if (reply === closing) closeWith(closing);
    else void speak(reply);
  };

  ws.on("message", (raw) => {
    const msg = parseRelayMessage(raw);
    if (!msg) return;
    if (msg.type === "setup") {
      session = store.get(setupSessionId(msg, boundSessionId));
      if (!session) {
        console.error("[mock] setup for unknown session; ending relay");
        sendEnd(ws);
        return;
      }
      const refusal = legRefusal(store, session.id, msg);
      if (refusal) {
        console.warn(`[mock ${session.id}] relay refused: ${refusal}`);
        session = undefined;
        ws.close();
        return;
      }
      const s = session;
      const strings = playbookStrings(s.playbookId, s.language);
      engine = new CoachEngine({
        strings,
        language: s.language,
        ...(s.goal ? { goal: s.goal } : {}),
        ...(coachLlm ? { llm: coachLlm } : {}),
        log: (m) => console.warn(`[coach ${s.id}] ${m}`),
      });
      // Same object: the recap/receipt read the facts the coach collected.
      s.ledger = engine.ledger;
      scheduler = new WhisperScheduler({
        deliver: (text) => hub.whisper(s.id, text),
        onOutcome: (turn, _text, outcome) => {
          if (outcome.status === "dropped") console.log(`[coach ${s.id}] whisper skipped (turn ${turn}): ${outcome.reason}`);
        },
        onCarry: (turn, toTurn) => console.log(`[coach ${s.id}] whisper for turn ${turn} carried to the pause after turn ${toTurn}`),
      });
      // welcomeGreeting is spoken by Twilio; record it. It is not coached (no whisper before the
      // conversation started), but its facts (agent name) go into the ledger.
      store.addLine(s.id, "opponent", strings.opponent.greeting);
      engine.observe(strings.opponent.greeting);
      return;
    }
    if (session) logRelayHearing(`mock ${session.id}`, msg);
    if (msg.type === "interrupt") {
      scheduler?.userStarted(); // the caller talked over Dana
      return;
    }
    if (msg.type === "prompt") {
      const text = String((msg as { voicePrompt?: unknown }).voicePrompt ?? "").trim();
      // Any prompt (even an empty one) means the caller's turn ended: release a held whisper.
      scheduler?.userStopped();
      if (!text) return;
      queue = queue.then(() => onUserSpoke(text)).catch((err: unknown) => {
        console.error(`[mock] reply failed: ${(err as Error).message}`);
      });
      return;
    }
    if (msg.type === "error") {
      console.error(`[mock] relay error: ${String((msg as { description?: unknown }).description ?? "")}`);
    }
  });

  ws.on("close", () => {
    closed = true;
    pendingReply?.abort();
    scheduler?.dispose();
    for (const t of timers) clearTimeout(t);
    timers.clear();
  });
}
