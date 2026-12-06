import { EventEmitter } from "node:events";
import type { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { playbookStrings } from "../src/playbooks/index.js";
import type { CoachHub } from "../src/relay/coach.js";
import { handleMock, whisperDurationMs } from "../src/relay/mock.js";
import { speechDurationMs } from "../src/relay/protocol.js";
import { SessionStore } from "../src/session/store.js";

const id = playbookStrings("cancel-subscription", "id-ID");
const CLOSING = id.opponent.closingLine;
const NOT_CANCELLED = id.coach.llm.notCancelled;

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
  endAt(): number | undefined {
    return this.sent.find((s) => s.msg.type === "end")?.at;
  }
}

/** Demo session whose scripted steps are used up, so the next caller prompt makes Dana say goodbye. */
function setup(opts: { deliver?: boolean } = {}) {
  const store = new SessionStore();
  const s = store.create({ callerNumber: "+6281200000000", mode: "demo", playbookId: "cancel-subscription", language: "id-ID" });
  const whispers: Array<{ at: number; text: string }> = [];
  const hub = {
    whisper: (_sessionId: string, text: string) => {
      if (opts.deliver === false) return false;
      whispers.push({ at: Date.now(), text });
      return true;
    },
  } as unknown as CoachHub;
  const ws = new FakeSocket();
  handleMock(ws as unknown as WebSocket, store, hub, undefined, s.id);
  ws.relay({ type: "setup" });
  // Prefilled transcript only (the coach engine did not observe it, so its ledger has no number).
  for (const step of id.opponent.fallbackSteps) store.addLine(s.id, "opponent", step.line);
  return { ws, whispers, start: Date.now() };
}

describe("mock relay: closing and caller-speaking bookkeeping (review fixes)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
  });
  afterEach(() => vi.useRealTimers());

  it("delays the end until the closing checklist whisper was spoken", async () => {
    const { ws, whispers, start } = setup();
    ws.relay({ type: "prompt", voicePrompt: "Saya tetap mau batal." });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ws.sent.some((m) => m.msg.token === CLOSING)).toBe(true);
    expect(whispers.map((w) => w.text)).toEqual([NOT_CANCELLED]);
    const whisperAt = whispers[0]!.at;
    const oldEnd = start + speechDurationMs(CLOSING) + 1_500;
    expect(whisperAt + whisperDurationMs(NOT_CANCELLED)).toBeGreaterThan(oldEnd); // the old end cut it off
    expect(ws.endAt()).toBe(whisperAt + whisperDurationMs(NOT_CANCELLED));
  });

  it("ends at the normal time when no whisper is delivered", async () => {
    const { ws, start } = setup({ deliver: false });
    ws.relay({ type: "prompt", voicePrompt: "Saya tetap mau batal." });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ws.endAt()).toBe(start + speechDurationMs(CLOSING) + 1_500);
  });

  it("logs Dana's lines only with LOG_TRANSCRIPT=1", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const danaLines = (): string[] => log.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("] Dana: "));
    try {
      vi.stubEnv("LOG_TRANSCRIPT", "");
      const first = setup();
      first.ws.relay({ type: "prompt", voicePrompt: "Saya tetap mau batal." });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(first.ws.sent.some((m) => m.msg.token === CLOSING)).toBe(true);
      expect(danaLines()).toEqual([]);

      vi.stubEnv("LOG_TRANSCRIPT", "1");
      const second = setup();
      second.ws.relay({ type: "prompt", voicePrompt: "Saya tetap mau batal." });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(danaLines()).toHaveLength(1);
      expect(danaLines()[0]).toContain(CLOSING);
    } finally {
      vi.unstubAllEnvs();
      log.mockRestore();
    }
  });

  it("an empty prompt after an interrupt releases the held whisper (700 ms pause, not the 4 s safety net)", async () => {
    const { ws, whispers, start } = setup();
    ws.relay({ type: "prompt", voicePrompt: "Saya tetap mau batal." });
    await vi.advanceTimersByTimeAsync(5_000);
    ws.relay({ type: "interrupt", utteranceUntilInterrupt: "" });
    await vi.advanceTimersByTimeAsync(100);
    ws.relay({ type: "prompt", voicePrompt: "  " });
    await vi.advanceTimersByTimeAsync(800);
    expect(whispers.map((w) => w.text)).toEqual([NOT_CANCELLED]);
    expect(whispers[0]!.at).toBe(start + 5_100 + 700);
  });
});
