import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { killSwitchActive } from "../src/guard/limits.js";
import { CoachHub } from "../src/relay/coach.js";
import { legRefusal } from "../src/relay/protocol.js";
import { buildServer } from "../src/server.js";
import { SessionStore, type LegRole } from "../src/session/store.js";
import { Orchestrator, type ConferenceApi } from "../src/twilio/orchestrator.js";

const newSession = (store: SessionStore, caller = "+15550001") =>
  store.create({ callerNumber: caller, mode: "demo", playbookId: "cancel-subscription", language: "en-US" });

/** Minimal stand-in for a ws WebSocket: records sends and close(). */
class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  sent: string[] = [];
  closed = false;
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
    this.readyState = 3;
    this.emit("close");
  }
}
const asWs = (s: FakeSocket): WebSocket => s as unknown as WebSocket;

describe("late webhooks from hung-up legs", () => {
  it("a retired CallSid cannot claim a pending slot (of any session) and is no longer owned", async () => {
    const store = new SessionStore();
    const a = newSession(store);
    store.attachCallSid(a.id, "CAold");
    expect(store.ownsCallSid(a.id, "CAold")).toBe(true);
    store.detachCallSid("CAold");
    expect(store.ownsCallSid(a.id, "CAold")).toBe(false);
    expect(store.isRetired("CAold")).toBe(true);

    const b = newSession(store, "+15550002");
    const claim = store.expectLeg("coach", b.id);
    expect(store.resolveLeg("coach", "CAold")).toBeUndefined();
    expect(store.pendingCount("coach")).toBe(1); // slot still waits for the real leg
    expect(store.resolveLeg("coach", "CAnew")?.id).toBe(b.id);
    await expect(claim).resolves.toBe("CAnew");
  });

  it("a webhook hinting another session (no slot) never claims the pending slot of a different session", async () => {
    const store = new SessionStore();
    const a = newSession(store);
    const b = newSession(store, "+15550002");
    const claim = store.expectLeg("opponent", b.id, "APmock");
    expect(store.resolveLeg("opponent", "CAlateA", a.id, "APmock")).toBeUndefined();
    expect(store.pendingCount("opponent")).toBe(1);
    expect(store.resolveLeg("opponent", "CAb", b.id, "APmock")?.id).toBe(b.id);
    await expect(claim).resolves.toBe("CAb");
  });

  it("legRefusal: retired or unclaimed CallSid is refused, the claimed one passes", () => {
    const store = new SessionStore();
    const s = newSession(store);
    store.attachCallSid(s.id, "CAok");
    store.attachCallSid(s.id, "CAgone");
    store.detachCallSid("CAgone");
    expect(legRefusal(store, s.id, { type: "setup", callSid: "CAok" })).toBeUndefined();
    expect(legRefusal(store, s.id, { type: "setup", callSid: "CAgone" })).toMatch(/hung up/);
    expect(legRefusal(store, s.id, { type: "setup", callSid: "CAstranger" })).toMatch(/not claimed/);
  });
});

describe("late app-call webhook after a claim timeout (orchestrator)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("session A's late webhook does not claim session B's slot; B's own webhook is still accepted", async () => {
    vi.useFakeTimers();
    const store = new SessionStore();
    const hungUp: string[] = [];
    const lateResults: Array<string | undefined> = [];
    let n = 0;
    const api: ConferenceApi = {
      conferences: (conferenceSid) => ({
        participants: {
          create: async (opts) => {
            const i = n++;
            const role: LegRole = opts.label === "coach" ? "coach" : "opponent";
            const appSid = role === "coach" ? "APcoach" : "APmock";
            if (conferenceSid === "CFb") {
              // B's TwiML App webhook (separate app call) arrives 2 s after the dial.
              setTimeout(() => store.resolveLeg(role, `CA_Bapp${i}`, undefined, appSid), 2_000);
            }
            // A's webhook does not arrive within the claim timeout (sent later, see below).
            return { callSid: `CA_part${i}` };
          },
        },
        update: async () => ({}),
      }),
      calls: (sid) => ({
        update: async () => {
          hungUp.push(sid);
          return {};
        },
      }),
    };
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const orch = new Orchestrator(store, () => api, {
        host: "h.example",
        from: "+15550000",
        mockAppSid: "APmock",
        coachAppSid: "APcoach",
        timeLimitSec: 360,
        legClaimTimeoutMs: 5_000,
      });
      const a = store.create({ callerNumber: "+15550001", mode: "demo", playbookId: "cancel-subscription", language: "en-US", userCallSid: "CAuserA" });
      const b = store.create({ callerNumber: "+15550002", mode: "demo", playbookId: "cancel-subscription", language: "en-US", userCallSid: "CAuserB" });

      const joinA = orch.onUserJoined(a, "CFa", "CAuserA");
      const joinB = orch.onUserJoined(b, "CFb", "CAuserB"); // queued behind A's opponent lock
      // A's app call webhook shows up 6 s after its dial: 1 s after A's claim timed out.
      setTimeout(() => lateResults.push(store.resolveLeg("opponent", "CA_Alate", undefined, "APmock")?.id), 6_000);
      await vi.advanceTimersByTimeAsync(60_000);
      await Promise.all([joinA, joinB]);

      expect(a.status).toBe("ended"); // opponent-no-webhook
      expect(hungUp).toContain("CA_part0");
      expect(lateResults).toEqual([undefined]); // late webhook refused...
      expect(store.isRetired("CA_Alate")).toBe(true); // ...and retired (its relay socket is refused too)
      expect(store.byCallSid("CA_Alate")).toBeUndefined();

      expect(b.status).toBe("live");
      expect(b.opponentCallSid).toBe("CA_part1");
      expect(b.opponentAppCallSid).toBe("CA_Bapp1"); // B's own webhook claimed B's slot
      expect(b.coachAppCallSid).toBe("CA_Bapp2");
      expect(store.pendingCount("opponent")).toBe(0);
      expect(store.pendingCount("coach")).toBe(0);
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });
});

describe("TwiML App webhooks for unclaimed legs (HTTP)", () => {
  const prev = process.env.SKIP_SIGNATURE;
  let base = "";
  let store: SessionStore;
  let close: () => void = () => undefined;

  beforeAll(async () => {
    process.env.SKIP_SIGNATURE = "1";
    delete process.env.PUBLIC_HOST;
    const built = buildServer({
      limits: { maxCallMinutes: 6, maxCallsPerDay: 5, maxTotalCallsPerDay: 25, maxConcurrent: 5, disabled: false },
      killSwitch: () => false,
      llm: undefined,
    });
    store = built.store;
    await new Promise<void>((r) => built.server.listen(0, r));
    base = `http://localhost:${(built.server.address() as AddressInfo).port}`;
    close = () => built.server.close();
  });

  afterAll(() => {
    close();
    if (prev === undefined) delete process.env.SKIP_SIGNATURE;
    else process.env.SKIP_SIGNATURE = prev;
  });

  const post = async (path: string, callSid: string): Promise<string> => {
    const res = await fetch(`${base}${path}`, { method: "POST", body: new URLSearchParams({ CallSid: callSid }) });
    return res.text();
  };

  it.each([
    ["/twiml/coach", "coach"],
    ["/twiml/mock", "opponent"],
  ] as const)("%s: retired or unknown CallSid gets a bare <Hangup/> and no token; the real leg still claims", async (path, role) => {
    const s = newSession(store, `+1555000${role.length}`);
    store.attachCallSid(s.id, `CAhung-${role}`);
    store.detachCallSid(`CAhung-${role}`);
    const claim = store.expectLeg(role, s.id);

    const xml = await post(path, `CAhung-${role}`);
    expect(xml).toContain("<Hangup/>");
    expect(xml).not.toContain("token=");
    expect(xml).not.toContain("<Connect");
    expect(xml).not.toContain("<Say");
    expect(store.pendingCount(role)).toBe(1);

    const ok = await post(path, `CAreal-${role}`);
    expect(ok).toContain("token=");
    await expect(claim).resolves.toBe(`CAreal-${role}`);

    // No pending slot at all: an unknown leg is hung up too.
    const stray = await post(path, `CAstray-${role}`);
    expect(stray).toContain("<Hangup/>");
    expect(stray).not.toContain("token=");
  });

  it.each([
    ["/twiml/coach", "coach", "APcoachApp"],
    ["/twiml/mock", "opponent", "APmockApp"],
  ] as const)("%s: app-leg webhook with its own CallSid claims by ApplicationSid; wrong app or second claim refused", async (path, role, appSid) => {
    const s = newSession(store, `+1555100${role.length}`);
    store.attachCallSid(s.id, `CA_A-${role}`); // participant CallSid from participants.create
    const claim = store.expectLeg(role, s.id, appSid);
    const send = async (callSid: string, applicationSid: string): Promise<string> => {
      const body = new URLSearchParams({ CallSid: callSid, ApplicationSid: applicationSid, Direction: "inbound", CallStatus: "ringing" });
      return (await fetch(`${base}${path}`, { method: "POST", body })).text();
    };

    const wrong = await send(`CA_X-${role}`, "APother");
    expect(wrong).toContain("<Hangup/>");
    expect(wrong).not.toContain("token=");
    expect(store.pendingCount(role)).toBe(1);

    const ok = await send(`CA_B-${role}`, appSid);
    expect(ok).toContain("token=");
    await expect(claim).resolves.toBe(`CA_B-${role}`);
    expect(store.ownsCallSid(s.id, `CA_B-${role}`)).toBe(true);

    const again = await send(`CA_C-${role}`, appSid); // slot already claimed
    expect(again).toContain("<Hangup/>");
    expect(again).not.toContain("token=");
  });
});

describe("CoachHub with two coach sockets for one session", () => {
  it("keeps only the newest socket and closes the older one", () => {
    const store = new SessionStore();
    const s = newSession(store);
    store.attachCallSid(s.id, "CAc1");
    store.attachCallSid(s.id, "CAc2");
    const hub = new CoachHub(store);
    const first = new FakeSocket();
    const second = new FakeSocket();
    hub.register(s.id, asWs(first), "CAc1");
    hub.register(s.id, asWs(second), "CAc2");
    expect(first.closed).toBe(true);
    expect(hub.whisper(s.id, "Ask for the refund.")).toBe(true);
    expect(first.sent).toHaveLength(0);
    expect(second.sent).toHaveLength(1);
    expect(hub.has(s.id)).toBe(true); // closing the old socket did not drop the new one
  });

  it("drops a socket whose coach leg was hung up after it connected", () => {
    const store = new SessionStore();
    const s = newSession(store);
    store.attachCallSid(s.id, "CAc1");
    const hub = new CoachHub(store);
    const sock = new FakeSocket();
    hub.register(s.id, asWs(sock), "CAc1");
    store.detachCallSid("CAc1");
    expect(hub.whisper(s.id, "x")).toBe(false);
    expect(sock.closed).toBe(true);
    expect(sock.sent).toHaveLength(0);
    expect(hub.has(s.id)).toBe(false);
  });
});

describe("kill switch file errors", () => {
  it.skipIf(process.getuid?.() === 0)("logs (does not hide) an unreadable flag file", () => {
    const dir = mkdtempSync(join(tmpdir(), "second-ear-"));
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      writeFileSync(join(dir, "placeholder"), "");
      chmodSync(dir, 0o000);
      expect(killSwitchActive({ KILL_SWITCH_FILE: join(dir, "flag") })).toBe(false);
      expect(err).toHaveBeenCalledWith(expect.stringContaining("EACCES"));
    } finally {
      chmodSync(dir, 0o700);
      rmSync(dir, { recursive: true, force: true });
      err.mockRestore();
    }
  });
});
