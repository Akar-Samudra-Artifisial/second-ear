import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BalanceWatch, balanceFailClosedFromEnv, minBalanceFromEnv } from "../src/guard/balance.js";
import { budgetFromEnv, DailyBudget, type BudgetConfig } from "../src/guard/budget.js";
import { DayCounters, limitsFile } from "../src/guard/counters.js";
import { BROWSER_BUCKET, CallLimiter, ipQuotaNetwork, limitBucket, limitsFromEnv, type LimitsConfig } from "../src/guard/limits.js";

const cfg: BudgetConfig = { dailyUsd: 2, ratePerMin: { pstn: 0.154, browser: 0.14 }, reserveMinutes: 3 };
const dirs: string[] = [];
const tmpFile = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "second-ear-budget-"));
  dirs.push(dir);
  return join(dir, "nested", "budget.json");
};

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("budgetFromEnv", () => {
  it("defaults to $2/day ($1.20 of it for browser calls) with PSTN/browser rates, overridable", () => {
    expect(budgetFromEnv({})).toEqual({ ...cfg, browserUsd: 1.2 });
    expect(budgetFromEnv({ DAILY_BUDGET_USD: "5", COST_PER_MIN_BROWSER_USD: "0.2", COST_PER_MIN_PSTN_USD: "x", BROWSER_BUDGET_USD: "3" })).toEqual({
      ...cfg,
      dailyUsd: 5,
      browserUsd: 3,
      ratePerMin: { pstn: 0.154, browser: 0.2 },
    });
    // The browser share never exceeds the whole budget.
    expect(budgetFromEnv({ DAILY_BUDGET_USD: "1", BROWSER_BUDGET_USD: "4" }).browserUsd).toBe(1);
  });
});

describe("DailyBudget", () => {
  it("charges started minutes × channel rate", () => {
    const b = new DailyBudget(tmpFile(), cfg);
    expect(b.costOf("pstn", 61_000)).toBeCloseTo(0.308);
    expect(b.costOf("browser", 10_000)).toBeCloseTo(0.14);
  });

  it("persists across a restart (atomic JSON file) and resets on the next UTC day", async () => {
    const file = tmpFile();
    let now = Date.parse("2026-12-05T10:00:00Z");
    const first = new DailyBudget(file, cfg, () => now);
    await first.record("pstn", 5 * 60_000);
    await first.record("browser", 2 * 60_000);
    expect(first.spentToday()).toBeCloseTo(0.77 + 0.28);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ day: "2026-12-05", calls: 2 });

    const restarted = new DailyBudget(file, cfg, () => now);
    expect(restarted.spentToday()).toBeCloseTo(1.05);
    now = Date.parse("2026-12-06T00:00:01Z");
    expect(restarted.spentToday()).toBe(0);
  });

  it("refuses new calls once spend + reserve for running sessions would exceed the budget", async () => {
    const b = new DailyBudget(tmpFile(), cfg);
    expect(b.canStart("pstn")).toBe(true);
    expect(b.canStart("pstn", ["pstn", "browser"])).toBe(true); // 3 × ~0.44 = 1.31
    await b.record("pstn", 10 * 60_000); // 1.54
    expect(b.canStart("browser")).toBe(true); // 1.54 + 0.42 = 1.96
    expect(b.canStart("pstn")).toBe(false); // 1.54 + 0.462
    expect(b.canStart("browser", ["pstn"])).toBe(false);
  });

  it("fails closed on a malformed or unreadable file (today counts as spent) and reopens the next UTC day", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const dir = mkdtempSync(join(tmpdir(), "second-ear-budget-"));
    dirs.push(dir);
    const file = join(dir, "b.json");
    writeFileSync(file, "{nope");
    let now = Date.parse("2026-12-05T10:00:00Z");
    const b = new DailyBudget(file, cfg, () => now);
    expect(b.spentToday()).toBe(2);
    expect(b.canStart("pstn")).toBe(false);
    expect(err.mock.calls.flat().join(" ")).toMatch(/malformed; failing closed/);
    now += 24 * 60 * 60 * 1000;
    expect(b.canStart("pstn")).toBe(true);
    // A directory where the file should be -> EISDIR: unreadable, also closed.
    const unreadable = new DailyBudget(dir, cfg);
    expect(unreadable.canStart("browser")).toBe(false);
    expect(err.mock.calls.flat().join(" ")).toMatch(/unreadable \(EISDIR\)/);
    err.mockRestore();
  });

  it("browser share: browser calls stop at BROWSER_BUDGET_USD while the phone line stays open", async () => {
    const shared: BudgetConfig = { ...cfg, browserUsd: 1.2 };
    const file = tmpFile();
    const b = new DailyBudget(file, shared);
    await b.record("browser", 6 * 60_000); // 0.84 browser
    expect(b.refusal("browser")).toBe("browser-limit"); // 0.84 + 0.42 > 1.2
    expect(b.refusal("pstn")).toBeUndefined(); // 0.84 + 0.462 ≤ 2
    expect(b.browserSpentToday()).toBeCloseTo(0.84);
    await b.record("pstn", 4 * 60_000); // total 1.456
    expect(b.refusal("pstn")).toBeUndefined(); // 1.456 + 0.462 = 1.918
    expect(b.refusal("pstn", ["pstn"])).toBe("budget");
    // Persisted with the browser share.
    expect(new DailyBudget(file, shared).refusal("browser")).toBe("browser-limit");
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ browserSpentUsd: 0.84 });
  });
});

describe("browser bucket", () => {
  const base: LimitsConfig = { maxCallMinutes: 6, maxCallsPerDay: 3, maxTotalCallsPerDay: 25, maxConcurrent: 5, disabled: false };

  it("client: identities share one browser bucket", () => {
    expect(limitBucket("client:browser-0123456789abcdef")).toBe(BROWSER_BUCKET);
    expect(limitBucket("CLIENT:x")).toBe(BROWSER_BUCKET);
    expect(limitBucket("+15550001")).toBe("+15550001");
    expect(limitBucket("anonymous")).toBe("anonymous");
  });

  it("has its own daily limit (default 15, env MAX_BROWSER_CALLS_PER_DAY)", () => {
    expect(limitsFromEnv({ MAX_BROWSER_CALLS_PER_DAY: "4" }).maxBrowserCallsPerDay).toBe(4);
    const limiter = new CallLimiter({ ...base, maxBrowserCallsPerDay: 2 }, Date.now, () => false);
    expect(limiter.admit("client:a").allowed).toBe(true);
    expect(limiter.admit("client:b").allowed).toBe(true);
    expect(limiter.check("client:c")).toEqual({ allowed: false, reason: "browser-limit" });
    expect(limiter.admit("client:c")).toEqual({ allowed: false, reason: "browser-limit" });
    expect(limiter.admit("+15550001").allowed).toBe(true); // phone callers unaffected

    const defaults = new CallLimiter({ ...base, maxTotalCallsPerDay: 100 }, Date.now, () => false);
    for (let i = 0; i < 15; i += 1) expect(defaults.admit(`client:${i}`).allowed).toBe(true);
    expect(defaults.admit("client:16")).toEqual({ allowed: false, reason: "browser-limit" });
  });

  it("check() does not count", () => {
    const limiter = new CallLimiter({ ...base, maxBrowserCallsPerDay: 1 }, Date.now, () => false);
    expect(limiter.check("client:a").allowed).toBe(true);
    expect(limiter.check("client:a").allowed).toBe(true);
    expect(limiter.admit("client:a")).toEqual({ allowed: true, callsToday: 1, totalToday: 1 });
  });
});

describe("BalanceWatch", () => {
  it("trips below MIN_BALANCE_USD (default 3) and recovers; a failed fetch keeps the state", async () => {
    expect(minBalanceFromEnv({})).toBe(3);
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    let next: () => Promise<{ balance: string; currency: string }> = async () => ({ balance: "2.50", currency: "USD" });
    const watch = new BalanceWatch(() => next(), 3);
    await watch.check();
    expect(watch.isLow()).toBe(true);
    next = async () => {
      throw new Error("timeout");
    };
    await watch.check();
    expect(watch.isLow()).toBe(true);
    next = async () => ({ balance: "24.10", currency: "USD" });
    await watch.check();
    expect(watch.isLow()).toBe(false);
    err.mockRestore();
    log.mockRestore();
  });

  it("after 3 failed fetches in a row: logs an error; stays open by default, closes with BALANCE_FAIL_CLOSED=1", async () => {
    expect(balanceFailClosedFromEnv({})).toBe(false);
    expect(balanceFailClosedFromEnv({ BALANCE_FAIL_CLOSED: "1" })).toBe(true);
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    let fail = true;
    const fetchBalance = async (): Promise<{ balance: string; currency: string }> => {
      if (fail) throw new Error("401 Authenticate");
      return { balance: "20.00", currency: "USD" };
    };

    const open = new BalanceWatch(fetchBalance, 3);
    for (let i = 0; i < 3; i += 1) await open.check();
    expect(open.isLow()).toBe(false);
    expect(err.mock.calls.flat().join(" ")).toMatch(/3 balance checks failed in a row; calls stay open/);

    err.mockClear();
    const closed = new BalanceWatch(fetchBalance, 3, { failClosed: true });
    await closed.check();
    await closed.check();
    expect(closed.isLow()).toBe(false); // 2 failures: not yet
    expect(err).not.toHaveBeenCalled();
    await closed.check();
    expect(closed.isLow()).toBe(true);
    expect(err.mock.calls.flat().join(" ")).toMatch(/BALANCE_FAIL_CLOSED=1, automatic kill switch ON/);
    fail = false;
    await closed.check();
    expect(closed.isLow()).toBe(false); // a successful check reopens
    err.mockRestore();
    warn.mockRestore();
    log.mockRestore();
  });
});

describe("persistent call limiter", () => {
  const base: LimitsConfig = { maxCallMinutes: 6, maxCallsPerDay: 2, maxTotalCallsPerDay: 3, maxConcurrent: 5, maxBrowserCallsPerDay: 1, disabled: false };

  it("keeps total, per-caller, browser and per-IP counts across a restart (atomic JSON file)", async () => {
    const file = tmpFile();
    const counters = new DayCounters(file);
    const first = new CallLimiter({ ...base, maxBrowserTokensPerIpPerDay: 1 }, Date.now, () => false, counters);
    expect(first.admit("+15550001").allowed).toBe(true);
    expect(first.admit("+15550001").allowed).toBe(true);
    expect(first.admit("client:browser-0123456789abcdef").allowed).toBe(true);
    first.countIp("203.0.113.7");
    await first.flush();
    const saved = readFileSync(file, "utf8");
    expect(saved).not.toContain("203.0.113.7"); // IP keys are hashed

    const restarted = new CallLimiter({ ...base, maxBrowserTokensPerIpPerDay: 1 }, Date.now, () => false, new DayCounters(file));
    expect(restarted.check("+15550001")).toEqual({ allowed: false, reason: "global-limit" });
    expect(restarted.ipAllowed("203.0.113.7")).toBe(false);
    expect(restarted.ipAllowed("203.0.113.8")).toBe(true);
  });

  it("per-caller and browser buckets survive a restart too", async () => {
    const file = tmpFile();
    const first = new CallLimiter({ ...base, maxTotalCallsPerDay: 50 }, Date.now, () => false, new DayCounters(file));
    first.admit("+15550002");
    first.admit("+15550002");
    first.admit("client:x");
    await first.flush();
    const again = new CallLimiter({ ...base, maxTotalCallsPerDay: 50 }, Date.now, () => false, new DayCounters(file));
    expect(again.check("+15550002")).toEqual({ allowed: false, reason: "daily-limit" });
    expect(again.check("client:y")).toEqual({ allowed: false, reason: "browser-limit" });
    expect(again.check("+15550003").allowed).toBe(true);
  });

  it("fails closed on a malformed counter file; yesterday's file starts fresh", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const dir = mkdtempSync(join(tmpdir(), "second-ear-limits-"));
    dirs.push(dir);
    const file = join(dir, "limits.json");
    writeFileSync(file, "[1,2");
    const broken = new CallLimiter(base, Date.now, () => false, new DayCounters(file));
    expect(broken.check("+15550001")).toEqual({ allowed: false, reason: "global-limit" });
    expect(broken.ipAllowed("198.51.100.1")).toBe(false);
    expect(err.mock.calls.flat().join(" ")).toMatch(/malformed; failing closed/);
    writeFileSync(file, JSON.stringify({ day: "2000-01-01", counts: { "*total*": 99 } }));
    expect(new CallLimiter(base, Date.now, () => false, new DayCounters(file)).check("+15550001").allowed).toBe(true);
    err.mockRestore();
  });

  it("LIMITS_FILE: default ./data/limits.json, `off` = memory only", () => {
    expect(limitsFile({})).toBe(join("data", "limits.json"));
    expect(limitsFile({ LIMITS_FILE: "/app/data/limits.json" })).toBe("/app/data/limits.json");
    expect(limitsFile({ LIMITS_FILE: "off" })).toBeUndefined();
  });
});

describe("per-IP browser token quota", () => {
  it("IPv4 per address, IPv4-mapped as IPv4, IPv6 per /64", () => {
    expect(ipQuotaNetwork("203.0.113.7")).toBe("203.0.113.7");
    expect(ipQuotaNetwork("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(ipQuotaNetwork("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(ipQuotaNetwork("2001:0db8:0001:0002:ffff:ffff:ffff:ffff")).toBe("2001:db8:1:2::/64");
    expect(ipQuotaNetwork("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(ipQuotaNetwork("[2001:db8:1:2::9]")).toBe("2001:db8:1:2::/64");
    expect(ipQuotaNetwork("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
  });

  it("allows BROWSER_TOKENS_PER_IP_PER_DAY (default 4) per network", () => {
    expect(limitsFromEnv({ BROWSER_TOKENS_PER_IP_PER_DAY: "2" }).maxBrowserTokensPerIpPerDay).toBe(2);
    const limiter = new CallLimiter(
      { maxCallMinutes: 6, maxCallsPerDay: 3, maxTotalCallsPerDay: 25, maxConcurrent: 5, disabled: false },
      Date.now,
      () => false,
    );
    for (let i = 0; i < 4; i += 1) {
      expect(limiter.ipAllowed(`2001:db8:5:6::${i + 1}`)).toBe(true);
      limiter.countIp(`2001:db8:5:6::${i + 1}`); // a different address in the same /64 each time
    }
    expect(limiter.ipAllowed("2001:db8:5:6:ffff::1")).toBe(false);
    expect(limiter.ipAllowed("2001:db8:5:7::1")).toBe(true); // next /64
    expect(limiter.ipAllowed("192.0.2.1")).toBe(true);
  });
});
