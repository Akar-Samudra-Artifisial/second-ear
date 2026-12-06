import { describe, expect, it, vi } from "vitest";
import type { LegRole } from "../src/session/store.js";
import { SessionStore } from "../src/session/store.js";
import type { Session } from "../src/session/types.js";
import { Orchestrator, type ConferenceApi, type OrchestratorConfig } from "../src/twilio/orchestrator.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const cfg: OrchestratorConfig = {
  host: "h.example",
  from: "+15550000",
  mockAppSid: "APmock",
  coachAppSid: "APcoach",
  timeLimitSec: 360,
  legClaimTimeoutMs: 500,
};

const appSidFor = (role: LegRole): string => (role === "coach" ? cfg.coachAppSid : cfg.mockAppSid);

interface Created {
  conferenceSid: string;
  role: LegRole;
  callSid: string;
}

/**
 * Fake Twilio: each participants.create "rings" the TwiML App, whose webhook (resolveLeg) arrives
 * BEFORE the REST response returns — the worst case for matching. Delays vary per call so that,
 * without the role lock, the second session's webhook would land first.
 */
function fakeTwilio(store: SessionStore, delays: Array<{ webhookMs: number; restMs: number }>) {
  const created: Created[] = [];
  const resolved = new Map<string, string | undefined>(); // callSid -> session id the webhook matched
  const hungUp: string[] = [];
  const completed: string[] = [];
  let n = 0;
  const api: ConferenceApi = {
    conferences: (conferenceSid) => ({
      participants: {
        create: async (opts) => {
          const i = n++;
          const delay = delays[i % delays.length]!;
          const role: LegRole = opts.label === "coach" ? "coach" : "opponent";
          const callSid = `CAleg${i}`;
          created.push({ conferenceSid, role, callSid });
          setTimeout(() => resolved.set(callSid, store.resolveLeg(role, callSid, undefined, appSidFor(role))?.id), delay.webhookMs);
          await sleep(delay.restMs);
          return { callSid };
        },
      },
      update: async () => {
        completed.push(conferenceSid);
        return {};
      },
    }),
    calls: (sid) => ({
      update: async () => {
        hungUp.push(sid);
        return {};
      },
    }),
  };
  return { api, created, resolved, hungUp, completed };
}

function newSession(store: SessionStore, caller: string, userCallSid: string): Session {
  return store.create({ callerNumber: caller, mode: "demo", playbookId: "cancel-subscription", language: "en-US", userCallSid });
}

describe("Orchestrator leg matching", () => {
  it("two sessions joining at the same time never get each other's legs", async () => {
    const store = new SessionStore();
    const fake = fakeTwilio(store, [
      { webhookMs: 40, restMs: 60 },
      { webhookMs: 5, restMs: 10 },
    ]);
    const orch = new Orchestrator(store, () => fake.api, cfg);
    const a = newSession(store, "+15550001", "CAuserA");
    const b = newSession(store, "+15550002", "CAuserB");
    const sessionByConf = new Map([
      ["CFa", a.id],
      ["CFb", b.id],
    ]);

    await Promise.all([orch.onUserJoined(a, "CFa", "CAuserA"), orch.onUserJoined(b, "CFb", "CAuserB")]);
    await sleep(60); // let the last webhook timers fire

    expect(fake.created).toHaveLength(4);
    for (const leg of fake.created) {
      expect(fake.resolved.get(leg.callSid), `${leg.role} ${leg.callSid}`).toBe(sessionByConf.get(leg.conferenceSid));
    }
    expect(a.opponentCallSid).toBeDefined();
    expect(a.coachCallSid).toBeDefined();
    expect(b.opponentCallSid).toBeDefined();
    expect(new Set([a.opponentCallSid, a.coachCallSid, b.opponentCallSid, b.coachCallSid]).size).toBe(4);
    expect(store.pendingCount("opponent")).toBe(0);
    expect(store.pendingCount("coach")).toBe(0);
  });

  it("opponent webhook never arrives: hangs the leg up, ends the session, and closes the conference", async () => {
    const store = new SessionStore();
    const hungUp: string[] = [];
    const completed: string[] = [];
    let n = 0;
    const api: ConferenceApi = {
      conferences: (sid) => ({
        participants: { create: async () => ({ callSid: `CAslow${n++}` }) }, // webhook never arrives
        update: async () => {
          completed.push(sid);
          return {};
        },
      }),
      calls: (sid) => ({
        update: async () => {
          hungUp.push(sid);
          return {};
        },
      }),
    };
    const orch = new Orchestrator(store, () => api, { ...cfg, legClaimTimeoutMs: 30 });
    const s = newSession(store, "+15550001", "CAuser");
    const started = Date.now();
    await orch.onUserJoined(s, "CF1", "CAuser");
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(n).toBe(1); // no coach dialed
    expect(hungUp).toEqual(["CAslow0"]);
    expect(s.status).toBe("ended");
    expect(s.opponentCallSid).toBeUndefined();
    expect(completed).toContain("CF1");
    expect(store.pendingCount("opponent")).toBe(0);
    // A late webhook for the abandoned leg is not matched to anything.
    expect(store.resolveLeg("opponent", "CAslow0")).toBeUndefined();
  });

  it("coach webhook never arrives: retries once, then ends the session", async () => {
    const store = new SessionStore();
    const hungUp: string[] = [];
    const completed: string[] = [];
    const created: string[] = [];
    let n = 0;
    const api: ConferenceApi = {
      conferences: (sid) => ({
        participants: {
          create: async (opts) => {
            const callSid = `CA${opts.label}${n++}`;
            created.push(callSid);
            // Only the opponent's webhook arrives.
            if (opts.label === "opponent") setTimeout(() => store.resolveLeg("opponent", callSid, undefined, "APmock"), 1);
            return { callSid };
          },
        },
        update: async () => {
          completed.push(sid);
          return {};
        },
      }),
      calls: (sid) => ({
        update: async () => {
          hungUp.push(sid);
          return {};
        },
      }),
    };
    const orch = new Orchestrator(store, () => api, { ...cfg, legClaimTimeoutMs: 30 });
    const s = newSession(store, "+15550001", "CAuser");
    await orch.onUserJoined(s, "CF1", "CAuser");
    expect(created).toEqual(["CAopponent0", "CAcoach1", "CAcoach2"]);
    expect(hungUp).toEqual(["CAcoach1", "CAcoach2"]);
    expect(s.opponentCallSid).toBe("CAopponent0");
    expect(s.coachCallSid).toBeUndefined();
    expect(s.status).toBe("ended");
    expect(completed).toContain("CF1");
  });

  it("a hung participants.create times out, frees the lock for the next session, and the late leg is hung up", async () => {
    const store = new SessionStore();
    const hungUp: string[] = [];
    let releaseHung: (v: { callSid: string }) => void = () => undefined;
    let n = 0;
    const api: ConferenceApi = {
      conferences: () => ({
        participants: {
          create: (opts) => {
            const i = n++;
            const role: LegRole = opts.label === "coach" ? "coach" : "opponent";
            if (i === 0) return new Promise((resolve) => (releaseHung = resolve)); // first create hangs
            const callSid = `CAok${i}`;
            setTimeout(() => store.resolveLeg(role, callSid, undefined, appSidFor(role)), 1);
            return Promise.resolve({ callSid });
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
    const orch = new Orchestrator(store, () => api, { ...cfg, createTimeoutMs: 40, legClaimTimeoutMs: 200 });
    const a = newSession(store, "+15550001", "CAuserA");
    const b = newSession(store, "+15550002", "CAuserB");

    const joinA = orch.onUserJoined(a, "CFa", "CAuserA");
    await sleep(5);
    const joinB = orch.onUserJoined(b, "CFb", "CAuserB"); // waits behind A's opponent lock
    await Promise.all([joinA, joinB]);

    expect(a.status).toBe("ended"); // opponent-create-timeout
    expect(store.pendingCount("opponent")).toBe(0);
    expect(b.status).toBe("live");
    expect(b.opponentCallSid).toBe("CAok1");
    expect(b.coachCallSid).toBe("CAok2");

    releaseHung({ callSid: "CAlate" });
    await sleep(5);
    expect(hungUp).toContain("CAlate");
  });

  it("removes the pending entry when participants.create fails", async () => {
    const store = new SessionStore();
    const api: ConferenceApi = {
      conferences: () => ({
        participants: {
          create: async () => {
            throw Object.assign(new Error("boom"), { code: 21220 });
          },
        },
        update: async () => ({}),
      }),
      calls: () => ({ update: async () => ({}) }),
    };
    const orch = new Orchestrator(store, () => api, cfg);
    const s = newSession(store, "+15550001", "CAuser");
    await orch.onUserJoined(s, "CF1", "CAuser");
    expect(store.pendingCount("opponent")).toBe(0);
    expect(s.status).toBe("ended");
  });
});

describe("app: participant legs (real call: webhook CallSid != participant CallSid)", () => {
  /**
   * Reproduces session 232c5f3a7a76: participants.create returns CA_A, but the TwiML App webhook
   * arrives as a separate call CA_B (Direction=inbound, no ParentCallSid) carrying ApplicationSid.
   */
  function twoCallTwilio(store: SessionStore, webhookAppSid: (role: LegRole) => string) {
    const hungUp: string[] = [];
    const completed: string[] = [];
    let n = 0;
    const api: ConferenceApi = {
      conferences: (sid) => ({
        participants: {
          create: async (opts) => {
            const i = n++;
            const role: LegRole = opts.label === "coach" ? "coach" : "opponent";
            setTimeout(() => store.resolveLeg(role, `CA_B${i}`, undefined, webhookAppSid(role)), 2);
            return { callSid: `CA_A${i}` };
          },
        },
        update: async () => {
          completed.push(sid);
          return {};
        },
      }),
      calls: (sid) => ({
        update: async () => {
          hungUp.push(sid);
          return {};
        },
      }),
    };
    return { api, hungUp, completed };
  }

  it("claims the slot by role + ApplicationSid and keeps both SIDs; nothing is hung up", async () => {
    const store = new SessionStore();
    const fake = twoCallTwilio(store, appSidFor);
    const orch = new Orchestrator(store, () => fake.api, { ...cfg, legClaimTimeoutMs: 100 });
    const s = newSession(store, "+15550001", "CAuser");
    await orch.onUserJoined(s, "CF1", "CAuser");

    expect(s.status).toBe("live");
    expect(s.opponentCallSid).toBe("CA_A0");
    expect(s.opponentAppCallSid).toBe("CA_B0");
    expect(s.coachCallSid).toBe("CA_A1");
    expect(s.coachAppCallSid).toBe("CA_B1");
    expect(fake.hungUp).toEqual([]);
    expect(fake.completed).toEqual([]);
    // Relay sockets run on the app calls, participant ops on the participant calls: both owned.
    for (const sid of ["CA_A0", "CA_B0", "CA_A1", "CA_B1"]) expect(store.ownsCallSid(s.id, sid)).toBe(true);
  });

  it("a webhook with the wrong ApplicationSid cannot claim: leg hung up after the claim timeout", async () => {
    const store = new SessionStore();
    const fake = twoCallTwilio(store, () => "APsomeoneElse");
    const orch = new Orchestrator(store, () => fake.api, { ...cfg, legClaimTimeoutMs: 30 });
    const s = newSession(store, "+15550001", "CAuser");
    await orch.onUserJoined(s, "CF1", "CAuser");

    expect(s.opponentCallSid).toBeUndefined();
    expect(fake.hungUp).toEqual(["CA_A0"]);
    expect(s.status).toBe("ended");
    expect(store.byCallSid("CA_B0")).toBeUndefined();
  });

  it("20404 while ending an already-finished conference is logged as info, not an error", async () => {
    const store = new SessionStore();
    const api: ConferenceApi = {
      conferences: () => ({
        participants: { create: async () => ({ callSid: "CAx" }) },
        update: async () => {
          throw Object.assign(new Error("not found"), { code: 20404, status: 404 });
        },
      }),
      calls: () => ({ update: async () => ({}) }),
    };
    const orch = new Orchestrator(store, () => api, cfg);
    const s = newSession(store, "+15550001", "CAuser");
    s.conferenceSid = "CF1";
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await orch.endConference(s, "test");
      expect(err).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith(expect.stringContaining("20404"));
    } finally {
      err.mockRestore();
      log.mockRestore();
    }
  });
});

describe("Orchestrator when the session ends mid-dial", () => {
  it("hangs up the leg just created, closes the conference, and dials nothing else", async () => {
    const store = new SessionStore();
    const fake = fakeTwilio(store, [{ webhookMs: 50, restMs: 10 }]);
    const orch = new Orchestrator(store, () => fake.api, cfg);
    const s = newSession(store, "+15550001", "CAuser");

    const joined = orch.onUserJoined(s, "CF1", "CAuser");
    await sleep(2); // opponent create in flight
    await orch.endConference(s, "user-left");
    await joined;

    expect(fake.created.map((c) => c.role)).toEqual(["opponent"]);
    expect(fake.hungUp).toEqual(["CAleg0"]);
    expect(fake.completed).toContain("CF1");
    expect(s.opponentCallSid).toBeUndefined();
    expect(store.pendingCount("opponent")).toBe(0);
  });

  it("does not dial anything if the session already ended", async () => {
    const store = new SessionStore();
    const fake = fakeTwilio(store, [{ webhookMs: 1, restMs: 1 }]);
    const orch = new Orchestrator(store, () => fake.api, cfg);
    const s = newSession(store, "+15550001", "CAuser");
    store.end(s.id);
    await orch.onUserJoined(s, "CF1", "CAuser");
    expect(fake.created).toHaveLength(0);
  });
});
