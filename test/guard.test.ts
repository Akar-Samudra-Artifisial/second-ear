import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { callerBucket, CallLimiter, killSwitchActive, limitsFromEnv, timeLimitSeconds, type LimitsConfig } from "../src/guard/limits.js";

const base: LimitsConfig = { maxCallMinutes: 6, maxCallsPerDay: 3, maxTotalCallsPerDay: 25, maxConcurrent: 2, disabled: false };

describe("limitsFromEnv", () => {
  it("uses safe defaults: 6 min, 3/caller/day, 25 total/day, 2 concurrent", () => {
    expect(limitsFromEnv({})).toEqual(base);
  });

  it("reads overrides, ignoring garbage", () => {
    expect(limitsFromEnv({ MAX_CALL_MINUTES: "2", MAX_CALLS_PER_DAY: "x", MAX_TOTAL_CALLS_PER_DAY: "10", MAX_CONCURRENT: "0" })).toEqual({
      ...base,
      maxCallMinutes: 2,
      maxTotalCallsPerDay: 10,
    });
  });

  it("converts minutes to a Twilio timeLimit in seconds", () => {
    expect(timeLimitSeconds(base)).toBe(360);
  });
});

describe("CallLimiter", () => {
  it("allows 3 calls per caller per UTC day, then rejects; resets next day", () => {
    let now = Date.parse("2026-12-03T10:00:00Z");
    const limiter = new CallLimiter(base, () => now, () => false);
    expect(limiter.admit("+15550001").allowed).toBe(true);
    expect(limiter.admit("+15550001").allowed).toBe(true);
    expect(limiter.admit("+15550001")).toEqual({ allowed: true, callsToday: 3, totalToday: 3 });
    expect(limiter.admit("+15550001")).toEqual({ allowed: false, reason: "daily-limit" });
    expect(limiter.admit("+15550002").allowed).toBe(true);
    now = Date.parse("2026-12-04T00:00:01Z");
    expect(limiter.admit("+15550001")).toEqual({ allowed: true, callsToday: 1, totalToday: 1 });
  });

  it("enforces the global daily budget across callers", () => {
    const limiter = new CallLimiter({ ...base, maxTotalCallsPerDay: 2 }, Date.now, () => false);
    expect(limiter.admit("+15550001").allowed).toBe(true);
    expect(limiter.admit("+15550002").allowed).toBe(true);
    expect(limiter.admit("+15550003")).toEqual({ allowed: false, reason: "global-limit" });
  });

  it("rejects when the concurrent session limit is reached, without counting the call", () => {
    const limiter = new CallLimiter(base, Date.now, () => false);
    expect(limiter.admit("+15550001", 2)).toEqual({ allowed: false, reason: "busy" });
    expect(limiter.admit("+15550001", 1)).toEqual({ allowed: true, callsToday: 1, totalToday: 1 });
  });

  it("hidden caller IDs share one bucket and get a polite anonymous-limit", () => {
    const limiter = new CallLimiter({ ...base, maxCallsPerDay: 2 }, Date.now, () => false);
    expect(limiter.admit("").allowed).toBe(true);
    expect(limiter.admit("Anonymous").allowed).toBe(true);
    expect(limiter.admit("unknown")).toEqual({ allowed: false, reason: "anonymous-limit" });
    expect(limiter.admit(undefined)).toEqual({ allowed: false, reason: "anonymous-limit" });
    expect(limiter.admit("+15550001").allowed).toBe(true);
  });

  it("kill switch rejects everyone and is evaluated per call", () => {
    let killed = false;
    const limiter = new CallLimiter(base, Date.now, () => killed);
    expect(limiter.admit("+15550001").allowed).toBe(true);
    killed = true;
    expect(limiter.admit("+15550001")).toEqual({ allowed: false, reason: "disabled" });
    expect(new CallLimiter({ ...base, disabled: true }, Date.now, () => false).admit("+1555")).toEqual({ allowed: false, reason: "disabled" });
  });
});

describe("killSwitchActive", () => {
  it("reads the env var and the flag file at call time", () => {
    const dir = mkdtempSync(join(tmpdir(), "second-ear-"));
    const flag = join(dir, "off");
    try {
      expect(killSwitchActive({ KILL_SWITCH_FILE: flag })).toBe(false);
      expect(killSwitchActive({ KILL_SWITCH_FILE: flag, SECOND_EAR_DISABLED: "1" })).toBe(true);
      writeFileSync(flag, "");
      expect(killSwitchActive({ KILL_SWITCH_FILE: flag })).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("callerBucket", () => {
  it("maps hidden/garbage caller IDs to the anonymous bucket", () => {
    expect(callerBucket("+6281234567890")).toBe("+6281234567890");
    expect(callerBucket("restricted")).toBe("anonymous");
    expect(callerBucket("client:alice")).toBe("anonymous");
  });
});
