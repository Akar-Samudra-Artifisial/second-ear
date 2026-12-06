import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WhisperScheduler, type ScheduleOutcome } from "../src/coach/scheduler.js";

function setup(opts: { maxUserSpeechMs?: number } = {}) {
  const delivered: string[] = [];
  const outcomes: Array<{ turn: number; text: string; outcome: ScheduleOutcome }> = [];
  const scheduler = new WhisperScheduler({
    ...opts,
    deliver: (text) => {
      delivered.push(text);
      return true;
    },
    onOutcome: (turn, text, outcome) => outcomes.push({ turn, text, outcome }),
  });
  const lastReason = (): string | undefined => {
    const o = outcomes.at(-1)?.outcome;
    return o?.status === "dropped" ? o.reason : undefined;
  };
  return { scheduler, delivered, outcomes, lastReason };
}

describe("WhisperScheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
  });
  afterEach(() => vi.useRealTimers());

  it("never whispers before the first opponent turn", () => {
    const { scheduler, delivered, lastReason } = setup();
    scheduler.offer(0, { text: "Tetap tegas.", priority: 1 });
    vi.advanceTimersByTime(10_000);
    expect(delivered).toEqual([]);
    expect(lastReason()).toBe("before the first opponent turn");
  });

  it("waits until the opponent finished speaking (readyAt)", () => {
    const { scheduler, delivered } = setup();
    const turn = scheduler.opponentSpoke(Date.now());
    scheduler.offer(turn, { text: "Tolak.", priority: 2, readyAt: Date.now() + 2_000 });
    vi.advanceTimersByTime(1_999);
    expect(delivered).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(delivered).toEqual(["Tolak."]);
  });

  it("holds while the caller speaks and sends after a 700 ms pause", () => {
    const { scheduler, delivered } = setup();
    const turn = scheduler.opponentSpoke(Date.now());
    scheduler.userStarted();
    scheduler.offer(turn, { text: "Tolak.", priority: 2 });
    vi.advanceTimersByTime(3_000);
    expect(delivered).toEqual([]);
    scheduler.userStopped();
    vi.advanceTimersByTime(699);
    expect(delivered).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(delivered).toEqual(["Tolak."]);
  });

  it("releases a 'caller speaking' that never got its prompt after 4 s", () => {
    const { scheduler, delivered } = setup();
    const turn = scheduler.opponentSpoke(Date.now());
    scheduler.userStarted(); // interrupt, but the prompt never arrives
    scheduler.offer(turn, { text: "Tolak.", priority: 2 });
    vi.advanceTimersByTime(4_699);
    expect(delivered).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(delivered).toEqual(["Tolak."]);
  });

  it("reports each offer's final outcome to its own onDone (sent / dropped / disposed)", () => {
    const { scheduler } = setup();
    const done: ScheduleOutcome[] = [];
    scheduler.offer(scheduler.opponentSpoke(Date.now()), { text: "A.", priority: 1, onDone: (o) => done.push(o) });
    const t2 = scheduler.opponentSpoke(Date.now());
    scheduler.offer(t2, { text: "B.", priority: 1, readyAt: Date.now() + 1_000, onDone: (o) => done.push(o) });
    scheduler.dispose();
    expect(done).toEqual([{ status: "sent" }, { status: "dropped", reason: "disposed" }]);
  });

  it("drops a whisper that is stale (> 6 s) because the caller never paused", () => {
    const { scheduler, delivered, lastReason } = setup({ maxUserSpeechMs: 60_000 });
    const turn = scheduler.opponentSpoke(Date.now());
    scheduler.userStarted();
    scheduler.offer(turn, { text: "Tolak.", priority: 1 });
    vi.advanceTimersByTime(6_100);
    expect(lastReason()).toMatch(/^stale \(not delivered within 6000 ms\)/);
    scheduler.userStopped();
    vi.advanceTimersByTime(2_000);
    expect(delivered).toEqual([]);
  });

  it("carries a pending whisper over a new opponent line; a failed newer decision lets it go after that line", () => {
    const { scheduler, delivered, outcomes } = setup();
    const t1 = scheduler.opponentSpoke(Date.now() + 3_000);
    scheduler.offer(t1, { text: "Lama.", priority: 2, readyAt: Date.now() + 3_000 });
    vi.advanceTimersByTime(1_000);
    // The caller answers before the TTS estimate ran out, Dana replies 0.5 s later (line of 1.5 s).
    scheduler.userStopped();
    vi.advanceTimersByTime(500);
    const t2 = scheduler.opponentSpoke(Date.now() + 1_500);
    vi.advanceTimersByTime(1_000);
    scheduler.skip(t2, "failed");
    vi.advanceTimersByTime(499);
    expect(delivered).toEqual([]); // never on top of Dana's new line
    vi.advanceTimersByTime(1);
    expect(delivered).toEqual(["Lama."]);
    expect(outcomes.map((o) => o.outcome)).toEqual([{ status: "sent" }]);
  });

  it("a carried whisper is dropped when the coach stays silent on the newer line", () => {
    const { scheduler, delivered, lastReason } = setup();
    const t1 = scheduler.opponentSpoke(Date.now() + 3_000);
    scheduler.offer(t1, { text: "Lama.", priority: 2, readyAt: Date.now() + 3_000 });
    vi.advanceTimersByTime(1_000);
    scheduler.userStopped();
    vi.advanceTimersByTime(500);
    const t2 = scheduler.opponentSpoke(Date.now() + 1_500);
    vi.advanceTimersByTime(900);
    scheduler.skip(t2, "silence");
    vi.advanceTimersByTime(10_000);
    expect(delivered).toEqual([]);
    expect(lastReason()).toBe("superseded by silence");
  });

  it("a carried whisper is not sent while the newer decision runs; the newer whisper then goes without cooldown", () => {
    const { scheduler, delivered, outcomes } = setup();
    const t1 = scheduler.opponentSpoke(Date.now() + 2_000);
    scheduler.offer(t1, { text: "Lama.", priority: 2, readyAt: Date.now() + 2_000 });
    vi.advanceTimersByTime(1_000);
    scheduler.userStopped();
    vi.advanceTimersByTime(500);
    const t2 = scheduler.opponentSpoke(Date.now() + 1_200);
    vi.advanceTimersByTime(2_000); // Dana's new line is over, the coach (slow) is still deciding on it
    expect(delivered).toEqual([]);
    scheduler.offer(t2, { text: "Baru.", priority: 2, readyAt: Date.now() - 800 });
    expect(delivered).toEqual(["Baru."]);
    expect(outcomes.map((o) => o.outcome)).toEqual([{ status: "dropped", reason: "replaced by a newer whisper" }, { status: "sent" }]);
  });

  it("after a whisper was already sent, the next turn follows the cooldown and a late old offer is refused", () => {
    const { scheduler, delivered, outcomes } = setup();
    const t1 = scheduler.opponentSpoke(Date.now());
    scheduler.offer(t1, { text: "Satu.", priority: 2 });
    vi.advanceTimersByTime(2_000);
    const t2 = scheduler.opponentSpoke(Date.now() + 1_500);
    scheduler.offer(t2, { text: "Dua.", priority: 2, readyAt: Date.now() + 1_500 });
    scheduler.offer(t1, { text: "Satu lagi.", priority: 1 });
    vi.advanceTimersByTime(10_000);
    const t3 = scheduler.opponentSpoke(Date.now());
    scheduler.offer(t3, { text: "Tiga.", priority: 2 });
    scheduler.offer(t2, { text: "Dua lagi.", priority: 1 });
    expect(delivered).toEqual(["Satu.", "Tiga."]);
    expect(outcomes.map((o) => o.outcome)).toEqual([
      { status: "sent" },
      { status: "dropped", reason: "already whispered this turn" },
      { status: "dropped", reason: "cooldown (3500 ms since last whisper)" },
      { status: "sent" },
      { status: "dropped", reason: "superseded (a newer whisper was sent)" },
    ]);
  });

  it("nothing is scheduled or sent after dispose (late coach decision)", () => {
    const { scheduler, delivered, lastReason } = setup();
    const t1 = scheduler.opponentSpoke(Date.now() + 2_000);
    scheduler.dispose();
    scheduler.offer(t1, { text: "Telat.", priority: 1, readyAt: Date.now() + 2_000 });
    scheduler.userStarted();
    scheduler.userStopped();
    scheduler.opponentSpoke(Date.now());
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(10_000);
    expect(delivered).toEqual([]);
    expect(lastReason()).toBe("disposed");
  });

  it("is due once the caller spoke after Dana's line, even before the TTS estimate ran out", () => {
    const { scheduler, delivered } = setup();
    const t1 = scheduler.opponentSpoke(Date.now() + 5_000);
    scheduler.offer(t1, { text: "Tolak.", priority: 2, readyAt: Date.now() + 5_000 });
    vi.advanceTimersByTime(1_000);
    scheduler.userStarted(); // talked over Dana
    vi.advanceTimersByTime(800);
    scheduler.userStopped();
    vi.advanceTimersByTime(699);
    expect(delivered).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(delivered).toEqual(["Tolak."]);
  });

  it("browser race: a decision that arrives after Dana spoke again is held, then sent once at the next pause", () => {
    const { scheduler, delivered, outcomes } = setup();
    const t1 = scheduler.opponentSpoke(Date.now() + 2_000);
    vi.advanceTimersByTime(2_500);
    scheduler.userStopped(); // caller answered
    vi.advanceTimersByTime(800);
    const t2 = scheduler.opponentSpoke(Date.now() + 2_000); // Dana's next line, coach decision for t1 still running
    vi.advanceTimersByTime(300);
    scheduler.offer(t1, { text: "Tolak.", priority: 2, readyAt: Date.now() - 1_100 });
    vi.advanceTimersByTime(700);
    scheduler.skip(t2, "failed"); // no newer tip: the held one goes after Dana's line
    vi.advanceTimersByTime(999);
    expect(delivered).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(delivered).toEqual(["Tolak."]);
    vi.advanceTimersByTime(10_000);
    expect(delivered).toEqual(["Tolak."]);
    expect(outcomes.map((o) => o.outcome)).toEqual([{ status: "sent" }]);
  });

  it("a whisper for the newer turn replaces a carried one (never two)", () => {
    const { scheduler, delivered, outcomes } = setup();
    const t1 = scheduler.opponentSpoke(Date.now() + 2_000);
    scheduler.offer(t1, { text: "Lama.", priority: 2, readyAt: Date.now() + 2_000 });
    const t2 = scheduler.opponentSpoke(Date.now() + 2_500);
    scheduler.offer(t2, { text: "Baru.", priority: 2, readyAt: Date.now() + 2_500 });
    scheduler.offer(t1, { text: "Lama sekali.", priority: 1 }); // a slow decision for t1 arrives last
    vi.advanceTimersByTime(10_000);
    expect(delivered).toEqual(["Baru."]);
    expect(outcomes.map((o) => o.outcome)).toEqual([
      { status: "dropped", reason: "replaced by a newer whisper" },
      { status: "dropped", reason: "superseded (a newer whisper is pending)" },
      { status: "sent" },
    ]);
  });

  it("does not carry a whisper past its maximum age", () => {
    const { scheduler, delivered, lastReason } = setup();
    const t1 = scheduler.opponentSpoke(Date.now());
    scheduler.userStarted();
    scheduler.offer(t1, { text: "Lama.", priority: 2 });
    vi.advanceTimersByTime(3_000);
    scheduler.userStopped();
    vi.advanceTimersByTime(300);
    scheduler.opponentSpoke(Date.now() + 5_000); // Dana's long line ends 8.3 s after it was due
    vi.advanceTimersByTime(10_000);
    expect(delivered).toEqual([]);
    expect(lastReason()).toMatch(/^stale \(not delivered within 6000 ms\)/);
  });

  it("one whisper per opponent turn", () => {
    const { scheduler, delivered, lastReason } = setup();
    const turn = scheduler.opponentSpoke(Date.now());
    scheduler.offer(turn, { text: "Satu.", priority: 1 });
    scheduler.offer(turn, { text: "Dua.", priority: 1 });
    expect(delivered).toEqual(["Satu."]);
    expect(lastReason()).toBe("already whispered this turn");
  });

  it("applies an 8 s cooldown, except for priority 1", () => {
    const { scheduler, delivered, lastReason } = setup();
    scheduler.offer(scheduler.opponentSpoke(Date.now()), { text: "A.", priority: 2 });
    vi.advanceTimersByTime(3_000);
    scheduler.offer(scheduler.opponentSpoke(Date.now()), { text: "B.", priority: 2 });
    expect(lastReason()).toMatch(/^cooldown/);
    vi.advanceTimersByTime(1_000);
    scheduler.offer(scheduler.opponentSpoke(Date.now()), { text: "C (checklist).", priority: 1 });
    vi.advanceTimersByTime(8_000);
    scheduler.offer(scheduler.opponentSpoke(Date.now()), { text: "D.", priority: 2 });
    expect(delivered).toEqual(["A.", "C (checklist).", "D."]);
  });
});
