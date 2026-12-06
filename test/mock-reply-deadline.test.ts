import { EventEmitter } from "node:events";
import type { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LlmClient } from "../src/llm/anthropic.js";
import { playbookStrings } from "../src/playbooks/index.js";
import type { CoachHub } from "../src/relay/coach.js";
import { handleMock, MOCK_REPLY_DEADLINE_MS, MOCK_REPLY_GIVE_UP_MS } from "../src/relay/mock.js";
import { SessionStore } from "../src/session/store.js";

const en = playbookStrings("cancel-subscription", "en-US");
const FILLER = en.opponent.fillerLine;
const FIRST_SCRIPTED = en.opponent.fallbackSteps[0]!.line;
const SECOND_SCRIPTED = en.opponent.fallbackSteps[1]!.line;

class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  readonly sent: Array<{ at: number; msg: Record<string, unknown> }> = [];
  send(data: string): void {
    this.sent.push({ at: Date.now(), msg: JSON.parse(data) as Record<string, unknown> });
  }
  close(): void {
    this.readyState = 3;
    this.emit("close");
  }
  relay(msg: Record<string, unknown>): void {
    this.emit("message", Buffer.from(JSON.stringify(msg)));
  }
  texts(): Array<{ at: number; token: string }> {
    return this.sent.filter((s) => s.msg.type === "text").map((s) => ({ at: s.at, token: String(s.msg.token) }));
  }
}

/** LLM whose reply resolves (or rejects) after `ms`, honouring the abort signal like the SDK. */
function slowLlm(ms: number, result: string | Error): LlmClient & { signals: AbortSignal[] } {
  const signals: AbortSignal[] = [];
  return {
    signals,
    reply: ({ signal }) =>
      new Promise<string>((resolve, reject) => {
        if (signal) signals.push(signal);
        const t = setTimeout(() => (result instanceof Error ? reject(result) : resolve(result)), ms);
        signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(new Error("Request was aborted."));
        });
      }),
  };
}

function setup(llm: LlmClient) {
  const store = new SessionStore();
  const s = store.create({ callerNumber: "+15550000000", mode: "demo", playbookId: "cancel-subscription", language: "en-US" });
  const hub = { whisper: () => true } as unknown as CoachHub;
  const ws = new FakeSocket();
  handleMock(ws as unknown as WebSocket, store, hub, llm, s.id);
  ws.relay({ type: "setup" });
  return { ws, store, sessionId: s.id, start: Date.now() };
}

describe("mock relay: Dana reply deadline", () => {
  let log: ReturnType<typeof vi.spyOn>;
  let err: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("documents the defaults: filler after 4 s, give up later", () => {
    expect(MOCK_REPLY_DEADLINE_MS).toBe(4_000);
    expect(MOCK_REPLY_GIVE_UP_MS).toBeGreaterThan(MOCK_REPLY_DEADLINE_MS);
  });

  it("slow LLM: filler at the deadline, then the real reply once (no duplicate)", async () => {
    const REPLY = "I understand. Can I offer you 50% off for three months?";
    const { ws, store, sessionId, start } = setup(slowLlm(6_000, REPLY));
    ws.relay({ type: "prompt", voicePrompt: "I want to cancel my membership." });
    await vi.advanceTimersByTimeAsync(MOCK_REPLY_DEADLINE_MS - 1);
    expect(ws.texts()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(ws.texts()).toEqual([{ at: start + MOCK_REPLY_DEADLINE_MS, token: FILLER }]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ws.texts()).toEqual([
      { at: start + MOCK_REPLY_DEADLINE_MS, token: FILLER },
      { at: start + 6_000, token: REPLY },
    ]);
    const opponent = store.get(sessionId)!.transcript.filter((l) => l.speaker === "opponent").map((l) => l.text);
    expect(opponent.slice(1)).toEqual([FILLER, REPLY]);
    const latency = log.mock.calls.flat().find((m: unknown) => String(m).includes("reply turn 1"));
    expect(latency).toBe(`[mock ${sessionId}] reply turn 1: llm (6000 ms, filler=yes)`);
    expect(String(latency)).not.toContain("cancel");
  });

  it("fast LLM: reply without a filler line", async () => {
    const REPLY = "Sorry to hear that. May I ask why?";
    const { ws, sessionId, start } = setup(slowLlm(800, REPLY));
    ws.relay({ type: "prompt", voicePrompt: "I want to cancel." });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ws.texts()).toEqual([{ at: start + 800, token: REPLY }]);
    expect(log.mock.calls.flat()).toContain(`[mock ${sessionId}] reply turn 1: llm (800 ms, filler=no)`);
  });

  it("LLM error before the deadline: scripted line right away, no filler", async () => {
    const { ws, start } = setup(slowLlm(1_000, new Error("529 overloaded")));
    ws.relay({ type: "prompt", voicePrompt: "I want to cancel." });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ws.texts()).toEqual([{ at: start + 1_000, token: FIRST_SCRIPTED }]);
    const logged = err.mock.calls.flat().join(" ");
    // Only the error name is logged, never the SDK message.
    expect(logged).toMatch(/reply turn 1: script \(llm failed: Error, 1000 ms, filler=no\)/);
    expect(logged).not.toContain("overloaded");
  });

  it("LLM hangs: filler, then aborted at the give-up limit and the scripted line is used once", async () => {
    const llm = slowLlm(60_000, "too late");
    const { ws, start } = setup(llm);
    ws.relay({ type: "prompt", voicePrompt: "I want to cancel." });
    await vi.advanceTimersByTimeAsync(70_000);
    expect(ws.texts()).toEqual([
      { at: start + MOCK_REPLY_DEADLINE_MS, token: FILLER },
      { at: start + MOCK_REPLY_GIVE_UP_MS, token: FIRST_SCRIPTED },
    ]);
    expect(llm.signals[0]?.aborted).toBe(true);
    expect(err.mock.calls.flat().join(" ")).toMatch(/gave up after \d+ ms, \d+ ms, filler=yes/);
    // The conversation keeps going: the next caller turn gets a reply again.
    ws.relay({ type: "prompt", voicePrompt: "Because I moved." });
    await vi.advanceTimersByTimeAsync(70_000);
    expect(ws.texts().map((t) => t.token)).toEqual([FILLER, FIRST_SCRIPTED, FILLER, SECOND_SCRIPTED]);
  });

  it("relay closing mid-wait aborts the LLM call; nothing is spoken, recorded, coached or scheduled after", async () => {
    const llm = slowLlm(60_000, "too late");
    const { ws, store, sessionId } = setup(llm);
    ws.relay({ type: "prompt", voicePrompt: "I want to cancel." });
    await vi.advanceTimersByTimeAsync(1_000);
    const linesBefore = store.get(sessionId)!.transcript.length;
    ws.close();
    await vi.advanceTimersByTimeAsync(70_000);
    expect(llm.signals[0]?.aborted).toBe(true);
    expect(ws.texts()).toEqual([]);
    expect(store.get(sessionId)!.transcript.length).toBe(linesBefore);
    expect(log.mock.calls.flat().join(" ")).not.toMatch(/decision turn/);
    expect(vi.getTimerCount()).toBe(0);
    // Closing is not an LLM failure: logged as a normal line, not an error.
    expect(err.mock.calls.flat().join(" ")).not.toMatch(/reply turn/);
    expect(log.mock.calls.flat()).toContain(`[mock ${sessionId}] reply turn 1: dropped (relay closed, 1000 ms, filler=no)`);
  });
});
