import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { isIPv4, isIPv6 } from "node:net";
import type { Language } from "../session/types.js";
import { DayCounters } from "./counters.js";

export interface LimitsConfig {
  maxCallMinutes: number;
  /** Per caller ID per UTC day. Hidden/unknown caller IDs share ONE bucket of this size. */
  maxCallsPerDay: number;
  /** All callers together per UTC day (protects the Twilio balance). */
  maxTotalCallsPerDay: number;
  /** Practice sessions running at the same time (each uses 3 Twilio legs). */
  maxConcurrent: number;
  /**
   * All browser callers (`client:` identities, Voice JS SDK) together per UTC day.
   * Unset = DEFAULT_BROWSER_CALLS_PER_DAY (env MAX_BROWSER_CALLS_PER_DAY).
   */
  maxBrowserCallsPerDay?: number;
  /**
   * Browser tokens one IP (IPv6: one /64) gets per UTC day.
   * Unset = DEFAULT_BROWSER_TOKENS_PER_IP_PER_DAY (env BROWSER_TOKENS_PER_IP_PER_DAY).
   */
  maxBrowserTokensPerIpPerDay?: number;
  /** Static kill switch (tests). At runtime the switch is also read per request, see killSwitchActive. */
  disabled: boolean;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return raw !== undefined && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

function positiveNumber(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return raw !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

export function limitsFromEnv(source: NodeJS.ProcessEnv = process.env): LimitsConfig {
  return {
    maxCallMinutes: positiveNumber(source.MAX_CALL_MINUTES, 6),
    maxCallsPerDay: positiveInt(source.MAX_CALLS_PER_DAY, 3),
    maxTotalCallsPerDay: positiveInt(source.MAX_TOTAL_CALLS_PER_DAY, 25),
    maxConcurrent: positiveInt(source.MAX_CONCURRENT, 2),
    ...(source.MAX_BROWSER_CALLS_PER_DAY !== undefined
      ? { maxBrowserCallsPerDay: positiveInt(source.MAX_BROWSER_CALLS_PER_DAY, DEFAULT_BROWSER_CALLS_PER_DAY) }
      : {}),
    ...(source.BROWSER_TOKENS_PER_IP_PER_DAY !== undefined
      ? { maxBrowserTokensPerIpPerDay: positiveInt(source.BROWSER_TOKENS_PER_IP_PER_DAY, DEFAULT_BROWSER_TOKENS_PER_IP_PER_DAY) }
      : {}),
    disabled: false,
  };
}

export const DEFAULT_BROWSER_CALLS_PER_DAY = 15;
export const DEFAULT_BROWSER_TOKENS_PER_IP_PER_DAY = 4;

export const DEFAULT_KILL_SWITCH_FILE = ".second-ear-disabled";

/**
 * Kill switch, evaluated on every inbound call (no restart needed):
 * env SECOND_EAR_DISABLED=1, or the flag file (KILL_SWITCH_FILE, default ./.second-ear-disabled) exists.
 */
export function killSwitchActive(source: NodeJS.ProcessEnv = process.env): boolean {
  if (source.SECOND_EAR_DISABLED === "1") return true;
  const file = source.KILL_SWITCH_FILE || DEFAULT_KILL_SWITCH_FILE;
  try {
    return statSync(file, { throwIfNoEntry: false }) !== undefined;
  } catch (err) {
    // e.g. EACCES on the mounted data dir: the switch cannot be read, so say so loudly.
    const code = (err as NodeJS.ErrnoException).code ?? "unknown";
    console.error(`[guard] kill switch file ${file} unreadable (${code}); treating the switch as OFF`);
    return false;
  }
}

/** Hard per-leg duration enforced by Twilio itself (`timeLimit`), even if this server dies. */
export function timeLimitSeconds(cfg: LimitsConfig): number {
  return Math.ceil(cfg.maxCallMinutes * 60);
}

export type RejectReason = "disabled" | "busy" | "global-limit" | "daily-limit" | "anonymous-limit" | "browser-limit" | "budget";

export type AdmitResult =
  | { allowed: true; callsToday: number; totalToday: number }
  | { allowed: false; reason: RejectReason };

/** Caller IDs that cannot identify a person share a single bucket. */
export const ANONYMOUS_BUCKET = "anonymous";

export function callerBucket(caller: string | undefined): string {
  const value = (caller ?? "").trim().toLowerCase();
  if (!value || ["anonymous", "unknown", "restricted", "private", "unavailable"].includes(value)) return ANONYMOUS_BUCKET;
  // Needs at least a few digits to count as a real caller ID.
  return /\d{4,}/.test(value.replace(/\D/g, "")) ? value : ANONYMOUS_BUCKET;
}

/** All browser (Voice JS SDK) callers share one bucket with its own daily size. */
export const BROWSER_BUCKET = "browser";

/** True for a Twilio Client identity (`client:<identity>`), i.e. the "Call from browser" button. */
export function isBrowserCaller(caller: string | undefined): boolean {
  return (caller ?? "").trim().toLowerCase().startsWith("client:");
}

/** Limit bucket of a caller: `client:` identities -> browser bucket, otherwise {@link callerBucket}. */
export function limitBucket(caller: string | undefined): string {
  return isBrowserCaller(caller) ? BROWSER_BUCKET : callerBucket(caller);
}

/** Expand an IPv6 address (no zone) to its first four 16-bit groups, or undefined if malformed. */
function ipv6Prefix64(ip: string): string | undefined {
  let addr = ip.toLowerCase();
  const v4Tail = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(addr);
  if (v4Tail) {
    const [a, b, c, d] = v4Tail.slice(2).map(Number) as [number, number, number, number];
    addr = `${v4Tail[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = addr.split("::");
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0) return undefined;
  const groups = [...head, ...Array<string>(fill).fill("0"), ...tail];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return undefined;
  return groups
    .slice(0, 4)
    .map((g) => parseInt(g, 16).toString(16))
    .join(":");
}

/**
 * Network a per-IP quota applies to: an IPv4 address as is (also IPv4-mapped IPv6), an IPv6
 * address by its /64 (one household/host usually owns a whole /64, so rotating inside it is free).
 */
export function ipQuotaNetwork(ip: string): string {
  const value = ip.trim().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(value);
  if (mapped) return mapped[1]!;
  if (isIPv4(value)) return value;
  if (isIPv6(value)) {
    const prefix = ipv6Prefix64(value);
    if (prefix) return `${prefix}::/64`;
  }
  return value.toLowerCase() || "unknown";
}

/** Counter key of an IP quota: hashed, so the counter file holds no raw addresses. */
function ipKey(ip: string): string {
  return `ip:${createHash("sha256").update(ipQuotaNetwork(ip)).digest("hex").slice(0, 16)}`;
}

/**
 * Kill switch + concurrency + global daily count + calls-per-caller-per-day + browser tokens per
 * IP (UTC day). Counters live in {@link DayCounters}: persisted when it has a file, else in memory.
 */
export class CallLimiter {
  constructor(
    private readonly cfg: LimitsConfig,
    private readonly now: () => number = Date.now,
    private readonly killSwitch: () => boolean = () => killSwitchActive(),
    private readonly counts: DayCounters = new DayCounters(undefined, now),
  ) {}

  /** True while this IP (IPv6: its /64) may still get a browser token today. */
  ipAllowed(ip: string): boolean {
    return this.counts.get(ipKey(ip)) < (this.cfg.maxBrowserTokensPerIpPerDay ?? DEFAULT_BROWSER_TOKENS_PER_IP_PER_DAY);
  }

  /** Count one browser token issued to this IP (IPv6: its /64). */
  countIp(ip: string): void {
    this.counts.increment(ipKey(ip));
  }

  /** Resolves when the counter file is written (shutdown, tests). */
  flush(): Promise<void> {
    return this.counts.flush();
  }

  private bucketLimit(bucket: string): number {
    return bucket === BROWSER_BUCKET ? (this.cfg.maxBrowserCallsPerDay ?? DEFAULT_BROWSER_CALLS_PER_DAY) : this.cfg.maxCallsPerDay;
  }

  /** Check without counting (e.g. before issuing a browser token). `active` = sessions currently running. */
  check(caller: string | undefined, active = 0): AdmitResult {
    if (this.cfg.disabled || this.killSwitch()) return { allowed: false, reason: "disabled" };
    if (active >= this.cfg.maxConcurrent) return { allowed: false, reason: "busy" };

    const total = this.counts.get("*total*");
    if (total >= this.cfg.maxTotalCallsPerDay) return { allowed: false, reason: "global-limit" };

    const bucket = limitBucket(caller);
    const used = this.counts.get(`caller:${bucket}`);
    if (used >= this.bucketLimit(bucket)) {
      const reason: RejectReason = bucket === BROWSER_BUCKET ? "browser-limit" : bucket === ANONYMOUS_BUCKET ? "anonymous-limit" : "daily-limit";
      return { allowed: false, reason };
    }
    return { allowed: true, callsToday: used, totalToday: total };
  }

  /** Check and, if allowed, count the call. `active` = sessions currently running. */
  admit(caller: string | undefined, active = 0): AdmitResult {
    const result = this.check(caller, active);
    if (!result.allowed) return result;
    const [callsToday = 0, totalToday = 0] = this.counts.increment(`caller:${limitBucket(caller)}`, "*total*");
    return { allowed: true, callsToday, totalToday };
  }
}

export const REJECT_MESSAGES: Record<RejectReason, Record<Language, string>> = {
  disabled: {
    "en-US": "Second Ear is paused right now. Please try again later. Goodbye.",
    "id-ID": "Second Ear sedang dijeda. Silakan coba lagi nanti. Sampai jumpa.",
  },
  busy: {
    "en-US": "All practice lines are busy right now. Please call again in a few minutes. Goodbye.",
    "id-ID": "Semua jalur latihan sedang dipakai. Silakan telepon lagi beberapa menit lagi. Sampai jumpa.",
  },
  "global-limit": {
    "en-US": "Second Ear has reached today's practice call limit. Please try again tomorrow. Goodbye.",
    "id-ID": "Second Ear sudah mencapai batas panggilan latihan hari ini. Silakan coba lagi besok. Sampai jumpa.",
  },
  "daily-limit": {
    "en-US": "You have reached today's practice call limit. Please try again tomorrow. Goodbye.",
    "id-ID": "Batas panggilan latihan hari ini sudah tercapai. Silakan coba lagi besok. Sampai jumpa.",
  },
  "anonymous-limit": {
    "en-US":
      "Sorry, we could not see your caller ID, and today's shared limit for hidden numbers is used up. Please call again with your caller ID shown, or try tomorrow. Goodbye.",
    "id-ID":
      "Maaf, nomor Anda tersembunyi dan batas bersama untuk nomor tersembunyi hari ini sudah habis. Silakan telepon lagi dengan nomor ditampilkan, atau coba besok. Sampai jumpa.",
  },
  "browser-limit": {
    "en-US": "Today's browser demo calls are used up. Please try again tomorrow, or call the phone number. Goodbye.",
    "id-ID": "Kuota panggilan demo dari browser hari ini sudah habis. Silakan coba lagi besok, atau telepon nomornya. Sampai jumpa.",
  },
  budget: {
    "en-US": "Demo capacity is reached for today. Thank you for trying Second Ear, please come back tomorrow. Goodbye.",
    "id-ID": "Kapasitas demo hari ini sudah penuh. Terima kasih sudah mencoba Second Ear, silakan kembali besok. Sampai jumpa.",
  },
};
