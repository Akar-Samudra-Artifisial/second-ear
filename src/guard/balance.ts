export const BALANCE_CHECK_INTERVAL_MS = 10 * 60 * 1000;

/** Consecutive failed balance fetches before an error is logged (and, if fail-closed, calls stop). */
export const BALANCE_FAILURE_THRESHOLD = 3;

export function minBalanceFromEnv(source: NodeJS.ProcessEnv = process.env): number {
  const value = Number(source.MIN_BALANCE_USD);
  return source.MIN_BALANCE_USD !== undefined && Number.isFinite(value) && value >= 0 ? value : 3;
}

/** BALANCE_FAIL_CLOSED=1: after repeated failed balance fetches, refuse new calls (default: keep open). */
export function balanceFailClosedFromEnv(source: NodeJS.ProcessEnv = process.env): boolean {
  return source.BALANCE_FAIL_CLOSED === "1";
}

export interface BalanceWatchOptions {
  /** Treat {@link BALANCE_FAILURE_THRESHOLD} consecutive failed fetches as "low" (refuse new calls). */
  failClosed?: boolean;
  failureThreshold?: number;
}

/**
 * Polls the Twilio account balance; below `minUsd` it trips an automatic kill switch (new calls
 * are refused) until a later check sees enough balance again. A failed check keeps the last state;
 * after `failureThreshold` failures in a row it logs an error and, when `failClosed`, trips too.
 */
export class BalanceWatch {
  private low = false;
  private failures = 0;
  private timer: NodeJS.Timeout | undefined;
  private readonly failClosed: boolean;
  private readonly failureThreshold: number;

  constructor(
    private readonly fetchBalance: () => Promise<{ balance: string; currency: string }>,
    private readonly minUsd: number,
    opts: BalanceWatchOptions = {},
  ) {
    this.failClosed = opts.failClosed ?? false;
    this.failureThreshold = opts.failureThreshold ?? BALANCE_FAILURE_THRESHOLD;
  }

  isLow(): boolean {
    return this.low;
  }

  private failed(reason: string): void {
    this.failures += 1;
    console.warn(`[balance] ${reason} (failure ${this.failures} in a row)`);
    if (this.failures !== this.failureThreshold) return;
    if (this.failClosed) {
      this.low = true;
      console.error(`[balance] ${this.failures} balance checks failed in a row: BALANCE_FAIL_CLOSED=1, automatic kill switch ON until a check succeeds`);
    } else {
      console.error(`[balance] ${this.failures} balance checks failed in a row; calls stay open (set BALANCE_FAIL_CLOSED=1 to refuse them instead)`);
    }
  }

  async check(): Promise<void> {
    let result: { balance: string; currency: string };
    try {
      result = await this.fetchBalance();
    } catch (err) {
      this.failed(`fetching the Twilio balance failed: ${(err as Error).message}`);
      return;
    }
    const value = Number(result.balance);
    if (!Number.isFinite(value)) {
      this.failed(`unexpected balance value from Twilio; keeping previous state (low=${this.low})`);
      return;
    }
    this.failures = 0;
    if (result.currency.toUpperCase() !== "USD") {
      console.warn(`[balance] balance currency is ${result.currency}, comparing against MIN_BALANCE_USD as-is`);
    }
    const wasLow = this.low;
    this.low = value < this.minUsd;
    if (this.low && !wasLow) {
      console.error(`[balance] Twilio balance ${value.toFixed(2)} ${result.currency} is below ${this.minUsd}: automatic kill switch ON`);
    } else if (!this.low && wasLow) {
      console.log(`[balance] Twilio balance ${value.toFixed(2)} ${result.currency} is back above ${this.minUsd}: automatic kill switch OFF`);
    }
  }

  start(intervalMs = BALANCE_CHECK_INTERVAL_MS): void {
    if (this.timer) return;
    void this.check();
    this.timer = setInterval(() => void this.check(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
