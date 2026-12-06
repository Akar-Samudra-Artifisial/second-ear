import { describe, expect, it } from "vitest";
import { maskPhone } from "../src/log.js";
import { encodeHandoff, parseHandoff } from "../src/session/handoff.js";
import { PREJOIN_TTL_MS, RELAY_TOKEN_TTL_MS, SessionStore } from "../src/session/store.js";
import { conferenceNameFor, languageForCaller, sessionIdFromConferenceName } from "../src/session/types.js";

describe("languageForCaller", () => {
  it("+62 caller ID -> id-ID, anything else -> en-US (judges)", () => {
    expect(languageForCaller("+6281234567890")).toBe("id-ID");
    expect(languageForCaller("+16672131860")).toBe("en-US");
    expect(languageForCaller("+44 20 7946 0000")).toBe("en-US");
    expect(languageForCaller(undefined)).toBe("en-US");
    expect(languageForCaller("anonymous")).toBe("en-US");
  });

  it("FORCE_LANGUAGE overrides when valid, is ignored otherwise", () => {
    expect(languageForCaller("+6281234567890", "en-US")).toBe("en-US");
    expect(languageForCaller("+15550001", "id-ID")).toBe("id-ID");
    expect(languageForCaller("+6281234567890", "fr-FR")).toBe("id-ID");
  });
});

describe("parseHandoff", () => {
  it("round-trips valid data", () => {
    const data = { sessionId: "a1b2c3d4e5f6", mode: "demo" as const, goal: "Cancel my gym" };
    expect(parseHandoff(encodeHandoff(data))).toEqual(data);
  });

  it("rejects missing, malformed or unsafe input", () => {
    expect(parseHandoff(undefined)).toBeUndefined();
    expect(parseHandoff("")).toBeUndefined();
    expect(parseHandoff("{not json")).toBeUndefined();
    expect(parseHandoff("[]")).toBeUndefined();
    expect(parseHandoff(JSON.stringify({ sessionId: "../etc", mode: "demo", goal: "x" }))).toBeUndefined();
  });

  it("normalizes mode and trims/limits goal", () => {
    const parsed = parseHandoff(JSON.stringify({ sessionId: "a1b2c3d4e5f6", mode: "weird", goal: `  ${"x".repeat(400)}` }));
    expect(parsed?.mode).toBe("demo");
    expect(parsed?.goal.length).toBe(300);
  });
});

describe("SessionStore", () => {
  it("resolves TwiML App legs by CallSid first, then by pending queue", () => {
    const store = new SessionStore();
    const s = store.create({ callerNumber: "+15550001", mode: "demo", playbookId: "cancel-subscription", language: "en-US", userCallSid: "CAuser" });
    expect(store.byCallSid("CAuser")?.id).toBe(s.id);
    store.expectLeg("opponent", s.id);
    expect(store.resolveLeg("opponent", "CAleg")?.id).toBe(s.id);
    expect(store.byCallSid("CAleg")?.id).toBe(s.id);
    expect(store.resolveLeg("coach", "CAother")).toBeUndefined();
  });

  it("a CallSid already attached to another session cannot claim the single pending slot (no hint)", async () => {
    const store = new SessionStore();
    const a = store.create({ callerNumber: "+15550001", mode: "demo", playbookId: "cancel-subscription", language: "en-US" });
    const b = store.create({ callerNumber: "+15550002", mode: "demo", playbookId: "cancel-subscription", language: "en-US" });
    store.expectLeg("opponent", a.id);
    expect(store.resolveLeg("opponent", "CAa")?.id).toBe(a.id); // normal first webhook, no hint
    const claimB = store.expectLeg("opponent", b.id);
    expect(store.resolveLeg("opponent", "CAa")).toBeUndefined(); // CAa belongs to a
    expect(store.pendingCount("opponent")).toBe(1);
    expect(store.byCallSid("CAa")?.id).toBe(a.id);
    expect(store.resolveLeg("opponent", "CAb")?.id).toBe(b.id);
    await expect(claimB).resolves.toBe("CAb");
  });

  it("prefers a session hint, refuses to guess between several pending legs, and cancels cleanly", async () => {
    const store = new SessionStore();
    const a = store.create({ callerNumber: "+15550001", mode: "demo", playbookId: "cancel-subscription", language: "en-US" });
    const b = store.create({ callerNumber: "+15550002", mode: "demo", playbookId: "cancel-subscription", language: "en-US" });
    const claimA = store.expectLeg("coach", a.id);
    const claimB = store.expectLeg("coach", b.id);
    expect(store.resolveLeg("coach", "CAx")).toBeUndefined(); // ambiguous: no guess
    expect(store.resolveLeg("coach", "CAb", b.id)?.id).toBe(b.id);
    await expect(claimB).resolves.toBe("CAb");
    store.cancelLeg("coach", a.id);
    await expect(claimA).resolves.toBeUndefined();
    expect(store.pendingCount("coach")).toBe(0);
  });

  it("relay tokens are single-use, route-bound, expire after 10 min, and die with the session", () => {
    let now = 1_000_000;
    const store = new SessionStore(() => now);
    const s = store.create({ callerNumber: "+15550001", mode: "demo", playbookId: "cancel-subscription", language: "en-US" });
    const other = store.create({ callerNumber: "+15550002", mode: "demo", playbookId: "cancel-subscription", language: "en-US" });

    const t1 = store.issueRelayToken(s.id, "coach");
    expect(store.consumeRelayToken(s.id, "coach", "nope")).toBeUndefined();
    expect(store.consumeRelayToken(s.id, "mock", t1)).toBeUndefined(); // wrong route
    expect(store.consumeRelayToken(other.id, "coach", t1)).toBeUndefined(); // wrong session
    expect(store.consumeRelayToken(s.id, "coach", t1)?.id).toBe(s.id);
    expect(store.consumeRelayToken(s.id, "coach", t1)).toBeUndefined(); // already used

    const t2 = store.issueRelayToken(s.id, "mock");
    now += RELAY_TOKEN_TTL_MS + 1;
    expect(store.consumeRelayToken(s.id, "mock", t2)).toBeUndefined(); // expired

    const t3 = store.issueRelayToken(s.id, "intake");
    store.end(s.id);
    expect(store.consumeRelayToken(s.id, "intake", t3)).toBeUndefined();
  });

  it("a session that never reaches the conference stops holding a slot after PREJOIN_TTL_MS", () => {
    let now = 1_000_000;
    const store = new SessionStore(() => now);
    const abandoned = store.create({ callerNumber: "+15550001", mode: "demo", playbookId: "cancel-subscription", language: "en-US" });
    const live = store.create({ callerNumber: "+15550002", mode: "demo", playbookId: "cancel-subscription", language: "en-US" });
    live.status = "live";
    const windowMs = 10 * 60_000;
    expect(store.activeCount(windowMs)).toBe(2);
    now += PREJOIN_TTL_MS + 1;
    expect(abandoned.status).toBe("intake");
    expect(store.activeCount(windowMs)).toBe(1); // only the live one
  });

  it("purges sessions past the TTL (and their CallSid index), keeps recent ones", () => {
    let now = Date.parse("2026-12-03T10:00:00Z");
    const store = new SessionStore(() => now);
    const old = store.create({ callerNumber: "+15550001", mode: "demo", playbookId: "cancel-subscription", language: "en-US", userCallSid: "CAold" });
    store.end(old.id);
    now += 8 * 24 * 60 * 60 * 1000;
    const fresh = store.create({ callerNumber: "+15550002", mode: "demo", playbookId: "cancel-subscription", language: "en-US" });
    expect(store.purge()).toBe(1);
    expect(store.get(old.id)).toBeUndefined();
    expect(store.byCallSid("CAold")).toBeUndefined();
    expect(store.get(fresh.id)?.id).toBe(fresh.id);
  });

  it("counts active sessions within a window", () => {
    let now = 1_000_000;
    const store = new SessionStore(() => now);
    const a = store.create({ callerNumber: "+15550001", mode: "demo", playbookId: "cancel-subscription", language: "en-US" });
    store.create({ callerNumber: "+15550002", mode: "demo", playbookId: "cancel-subscription", language: "en-US" });
    expect(store.activeCount(60_000)).toBe(2);
    store.end(a.id);
    expect(store.activeCount(60_000)).toBe(1);
    now += 120_000; // stale sessions stop counting
    expect(store.activeCount(60_000)).toBe(0);
  });

  it("maps conference names to session ids", () => {
    expect(conferenceNameFor("abc")).toBe("se-abc");
    expect(sessionIdFromConferenceName("se-abc")).toBe("abc");
    expect(sessionIdFromConferenceName("other")).toBeUndefined();
  });
});

describe("maskPhone", () => {
  it("always shows only *** plus the last 2-4 digits, whatever the length", () => {
    expect(maskPhone("+6281234567890")).toBe("***7890");
    expect(maskPhone("+16672131860")).toBe("***1860");
    expect(maskPhone("+1 (555) 000-1234")).toBe("***1234");
    expect(maskPhone("5550001")).toBe("***0001");
    expect(maskPhone("12345")).toBe("***45");
    expect(maskPhone("123")).toBe("***");
    expect(maskPhone(undefined)).toBe("-");
  });

  it("passes non-numbers through", () => {
    expect(maskPhone("client:alice")).toBe("client:alice");
    expect(maskPhone("anonymous")).toBe("anonymous");
    expect(maskPhone("app:AP00000000000000000000000000000000")).toBe("app:AP00000000000000000000000000000000");
  });
});
