import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

/** How the caller reached us: phone network (inbound/call-me) or the browser button (Voice JS SDK). */
export type CallChannel = "pstn" | "browser";

export interface BudgetConfig {
  /** Estimated Twilio spend allowed per UTC day, in USD (all channels together). */
  dailyUsd: number;
  /**
   * Part of `dailyUsd` the browser button may use (env BROWSER_BUDGET_USD), so the phone line
   * stays open when browser demos run out. Unset = no separate browser cap.
   */
  browserUsd?: number;
  /** Estimated USD per started minute of a whole session (all legs), per channel. */
  ratePerMin: Record<CallChannel, number>;
  /** Minutes reserved per running session when deciding whether a new call still fits. */
  reserveMinutes: number;
}

function positiveNumber(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return raw !== undefined && raw.trim() !== "" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Defaults: $2/day, of which at most $1.20 for browser calls. PSTN demo ≈ $0.154/min (number +
 * 2× ConversationRelay + conference legs), browser ≈ $0.14/min (Client $0.004 + 2× CR $0.07 + app
 * connect). Override per env.
 */
export function budgetFromEnv(source: NodeJS.ProcessEnv = process.env): BudgetConfig {
  const dailyUsd = positiveNumber(source.DAILY_BUDGET_USD, 2);
  return {
    dailyUsd,
    browserUsd: Math.min(positiveNumber(source.BROWSER_BUDGET_USD, 1.2), dailyUsd),
    ratePerMin: {
      pstn: positiveNumber(source.COST_PER_MIN_PSTN_USD, 0.154),
      browser: positiveNumber(source.COST_PER_MIN_BROWSER_USD, 0.14),
    },
    reserveMinutes: positiveNumber(source.BUDGET_RESERVE_MINUTES, 3),
  };
}

/** Default counter file (container: /app/data/budget.json on the data volume). */
export function budgetFile(source: NodeJS.ProcessEnv = process.env): string {
  return source.BUDGET_FILE?.trim() || path.join("data", "budget.json");
}

interface BudgetState {
  day: string;
  spentUsd: number;
  browserSpentUsd: number;
  calls: number;
}

/** Why a new call does not fit: whole daily budget, or only the browser share of it. */
export type BudgetRefusal = "budget" | "browser-limit";

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : undefined;
}

/**
 * Estimated daily Twilio spend, persisted as JSON (atomic tmp + rename, like the receipt store) so
 * a restart does not reset it. Costs are recorded when a session ends: started minutes × rate.
 * An unreadable or malformed file fails CLOSED: today counts as fully spent (until 00:00 UTC).
 */
export class DailyBudget {
  private state: BudgetState;
  private writing: Promise<void> = Promise.resolve();

  constructor(
    private readonly file: string,
    private readonly cfg: BudgetConfig,
    private readonly now: () => number = Date.now,
  ) {
    this.state = this.load();
  }

  private day(): string {
    return new Date(this.now()).toISOString().slice(0, 10);
  }

  private exhausted(reason: string): BudgetState {
    console.error(
      `[budget] ${this.file} ${reason}; failing closed: today's budget counts as spent, new calls are refused until 00:00 UTC (fix or delete the file to reopen)`,
    );
    return { day: this.day(), spentUsd: this.cfg.dailyUsd, browserSpentUsd: this.cfg.browserUsd ?? this.cfg.dailyUsd, calls: 0 };
  }

  private load(): BudgetState {
    let raw: string;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return { day: this.day(), spentUsd: 0, browserSpentUsd: 0, calls: 0 };
      return this.exhausted(`is unreadable (${code ?? "unknown"})`);
    }
    try {
      const parsed = JSON.parse(raw) as Partial<Record<keyof BudgetState, unknown>>;
      const spentUsd = finiteNonNegative(parsed.spentUsd);
      if (typeof parsed.day === "string" && spentUsd !== undefined) {
        return {
          day: parsed.day,
          spentUsd,
          browserSpentUsd: finiteNonNegative(parsed.browserSpentUsd) ?? 0,
          calls: finiteNonNegative(parsed.calls) ?? 0,
        };
      }
    } catch {
      // fall through
    }
    return this.exhausted("is malformed");
  }

  /** Today's state (rolls over at the UTC day boundary). */
  private today(): BudgetState {
    const day = this.day();
    if (this.state.day !== day) this.state = { day, spentUsd: 0, browserSpentUsd: 0, calls: 0 };
    return this.state;
  }

  spentToday(): number {
    return this.today().spentUsd;
  }

  browserSpentToday(): number {
    return this.today().browserSpentUsd;
  }

  /** Estimated cost of a session that ran `durationMs` (started minutes × channel rate). */
  costOf(channel: CallChannel, durationMs: number): number {
    const minutes = Math.max(1, Math.ceil(Math.max(0, durationMs) / 60_000));
    return minutes * this.cfg.ratePerMin[channel];
  }

  /**
   * Why a new `channel` call would not fit, or undefined when it does: spend so far + a reserve
   * for every running session (`running`) and for the new one must stay within the daily budget,
   * and for browser calls also within the browser share.
   */
  refusal(channel: CallChannel, running: readonly CallChannel[] = []): BudgetRefusal | undefined {
    const reserve = (c: CallChannel): number => this.cfg.reserveMinutes * this.cfg.ratePerMin[c];
    const state = this.today();
    const projected = state.spentUsd + running.reduce((sum, c) => sum + reserve(c), 0) + reserve(channel);
    if (projected > this.cfg.dailyUsd + 1e-9) return "budget";
    if (channel === "browser" && this.cfg.browserUsd !== undefined) {
      const browserRunning = running.filter((c) => c === "browser").length;
      const projectedBrowser = state.browserSpentUsd + (browserRunning + 1) * reserve("browser");
      if (projectedBrowser > this.cfg.browserUsd + 1e-9) return "browser-limit";
    }
    return undefined;
  }

  canStart(channel: CallChannel, running: readonly CallChannel[] = []): boolean {
    return this.refusal(channel, running) === undefined;
  }

  /** Add an ended session's estimated cost and persist. Resolves once written (errors are logged). */
  record(channel: CallChannel, durationMs: number): Promise<void> {
    const state = this.today();
    const cost = this.costOf(channel, durationMs);
    const round = (n: number): number => Math.round(n * 10_000) / 10_000;
    state.spentUsd = round(state.spentUsd + cost);
    if (channel === "browser") state.browserSpentUsd = round(state.browserSpentUsd + cost);
    state.calls += 1;
    if (state.spentUsd >= this.cfg.dailyUsd) {
      console.error(`[budget] daily budget reached: ~$${state.spentUsd.toFixed(2)} of $${this.cfg.dailyUsd.toFixed(2)}; new calls are refused until 00:00 UTC`);
    } else if (channel === "browser" && this.cfg.browserUsd !== undefined && state.browserSpentUsd >= this.cfg.browserUsd) {
      console.warn(`[budget] browser share reached: ~$${state.browserSpentUsd.toFixed(2)} of $${this.cfg.browserUsd.toFixed(2)}; browser calls are refused until 00:00 UTC, the phone line stays open`);
    }
    return this.persist();
  }

  /** Resolves when every pending write has finished (shutdown). */
  flush(): Promise<void> {
    return this.writing;
  }

  private persist(): Promise<void> {
    const snapshot = JSON.stringify(this.state);
    this.writing = this.writing.then(async () => {
      try {
        const dir = path.dirname(this.file);
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const tmp = path.join(dir, `.${path.basename(this.file)}.${process.pid}.tmp`);
        await writeFile(tmp, snapshot, { mode: 0o600 });
        await rename(tmp, this.file);
      } catch (err) {
        console.error(`[budget] saving ${this.file} failed: ${(err as Error).message}`);
      }
    });
    return this.writing;
  }
}
