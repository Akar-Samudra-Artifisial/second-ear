import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Counter file of the call limiter (env LIMITS_FILE, default ./data/limits.json; container
 * /app/data/limits.json). LIMITS_FILE=off keeps the counters in memory only (tests).
 */
export function limitsFile(source: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = source.LIMITS_FILE?.trim();
  if (raw === "off") return undefined;
  return raw || path.join("data", "limits.json");
}

interface CountersFile {
  day: string;
  counts: Record<string, number>;
}

/**
 * Per-UTC-day counters (call limiter: total, per caller, browser bucket, per IP), optionally
 * persisted as JSON with an atomic tmp + rename write so a restart does not reset them.
 * An unreadable or malformed file fails CLOSED: every counter reads as exhausted until 00:00 UTC.
 */
export class DayCounters {
  private day: string;
  private counts = new Map<string, number>();
  private closed = false;
  private writing: Promise<void> = Promise.resolve();

  constructor(
    private readonly file?: string,
    private readonly now: () => number = Date.now,
  ) {
    this.day = this.currentDay();
    if (file) this.load(file);
  }

  private currentDay(): string {
    return new Date(this.now()).toISOString().slice(0, 10);
  }

  private load(file: string): void {
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      this.failClosed(`is unreadable (${code ?? "unknown"})`);
      return;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<Record<keyof CountersFile, unknown>>;
      if (typeof parsed.day === "string" && parsed.counts && typeof parsed.counts === "object" && !Array.isArray(parsed.counts)) {
        if (parsed.day !== this.day) return; // yesterday's counters: start fresh
        for (const [key, value] of Object.entries(parsed.counts as Record<string, unknown>)) {
          if (typeof value === "number" && Number.isFinite(value) && value >= 0) this.counts.set(key, value);
        }
        return;
      }
    } catch {
      // fall through
    }
    this.failClosed("is malformed");
  }

  private failClosed(reason: string): void {
    this.closed = true;
    console.error(
      `[limits] ${this.file} ${reason}; failing closed: all call limits count as used up until 00:00 UTC (fix or delete the file to reopen)`,
    );
  }

  /** Roll over at the UTC day boundary (also reopens after a fail-closed day). */
  private rollover(): void {
    const day = this.currentDay();
    if (day === this.day) return;
    this.day = day;
    this.counts.clear();
    this.closed = false;
  }

  /** Today's value; Infinity while failed closed. */
  get(key: string): number {
    this.rollover();
    return this.closed ? Number.POSITIVE_INFINITY : (this.counts.get(key) ?? 0);
  }

  /** Add 1 to each key and persist; returns the new values in order. */
  increment(...keys: string[]): number[] {
    this.rollover();
    const values = keys.map((key) => {
      const next = (this.counts.get(key) ?? 0) + 1;
      this.counts.set(key, next);
      return next;
    });
    void this.persist();
    return values;
  }

  /** Resolves when every pending write has finished (shutdown, tests). */
  flush(): Promise<void> {
    return this.writing;
  }

  private persist(): Promise<void> {
    const file = this.file;
    if (!file) return this.writing;
    const snapshot = JSON.stringify({ day: this.day, counts: Object.fromEntries(this.counts) } satisfies CountersFile);
    this.writing = this.writing.then(async () => {
      try {
        const dir = path.dirname(file);
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
        await writeFile(tmp, snapshot, { mode: 0o600 });
        await rename(tmp, file);
      } catch (err) {
        console.error(`[limits] saving ${file} failed: ${(err as Error).message}`);
      }
    });
    return this.writing;
  }
}
