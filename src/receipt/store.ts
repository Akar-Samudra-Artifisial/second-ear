import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { optionalEnv } from "../config.js";
import { DEFAULT_SESSION_TTL_MS } from "../session/store.js";
import { newReceiptCode, normalizeReceiptCode, type Receipt } from "./builder.js";

/** Temp files of an interrupted save older than this are purged. */
export const STALE_TMP_MS = 60 * 60 * 1000;

/** Default receipt directory (container: /app/data/receipts, next to the kill switch file). */
export function receiptDir(): string {
  return optionalEnv("RECEIPT_DIR") ?? path.join("data", "receipts");
}

/**
 * Receipts as one JSON file per code (survives restarts, no extra dependency). Files older than
 * the session TTL (7 days) are treated as missing and purged.
 */
export class ReceiptStore {
  constructor(
    private readonly dir: string = receiptDir(),
    private readonly ttlMs: number = DEFAULT_SESSION_TTL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** Only ever called with a validated code, so the path cannot escape the directory. */
  private file(code: string): string {
    return path.join(this.dir, `${code}.json`);
  }

  /** A code no stored receipt uses yet. */
  async freshCode(): Promise<string> {
    for (let i = 0; i < 5; i += 1) {
      const code = newReceiptCode();
      if (!(await this.exists(code))) return code;
    }
    throw new Error("could not find a free receipt code");
  }

  private async exists(code: string): Promise<boolean> {
    return (await stat(this.file(code)).catch(() => undefined)) !== undefined;
  }

  /** Atomic write (tmp + rename), owner-only permissions. */
  async save(receipt: Receipt): Promise<void> {
    const code = normalizeReceiptCode(receipt.code);
    if (!code || code !== receipt.code) throw new Error("invalid receipt code");
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(this.dir, `.${code}.${process.pid}.tmp`);
    await writeFile(tmp, JSON.stringify(receipt), { mode: 0o600 });
    await rename(tmp, this.file(code));
  }

  /** The receipt, or undefined when the code is malformed, unknown, unreadable or expired. */
  async get(rawCode: string | undefined): Promise<Receipt | undefined> {
    const code = normalizeReceiptCode(rawCode);
    if (!code) return undefined;
    let receipt: Receipt;
    try {
      receipt = JSON.parse(await readFile(this.file(code), "utf8")) as Receipt;
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code !== "ENOENT") console.error(`[receipt] reading ${code} failed: ${e.code ?? e.message}`);
      return undefined;
    }
    if (receipt.code !== code || this.expired(receipt.createdAt)) return undefined;
    return receipt;
  }

  private expired(createdAt: unknown): boolean {
    return typeof createdAt !== "number" || createdAt < this.now() - this.ttlMs;
  }

  /** Delete receipts older than the TTL. Returns how many were removed. */
  async purge(): Promise<number> {
    const names = await readdir(this.dir).catch(() => [] as string[]);
    let removed = 0;
    for (const name of names) {
      // Leftover of an interrupted atomic write (".<code>.<pid>.tmp"): removed after an hour.
      if (name.startsWith(".") && name.endsWith(".tmp")) {
        const file = path.join(this.dir, name);
        try {
          const { mtimeMs } = await stat(file);
          if (this.now() - mtimeMs <= STALE_TMP_MS) continue;
          await rm(file, { force: true });
          removed += 1;
        } catch (err) {
          console.error(`[receipt] purge of ${name} failed: ${(err as Error).message}`);
        }
        continue;
      }
      const code = name.endsWith(".json") ? normalizeReceiptCode(name.slice(0, -5)) : undefined;
      if (!code) continue;
      const file = this.file(code);
      try {
        const { createdAt } = JSON.parse(await readFile(file, "utf8")) as { createdAt?: unknown };
        if (!this.expired(createdAt)) continue;
        await rm(file, { force: true });
        removed += 1;
      } catch (err) {
        console.error(`[receipt] purge of ${code} failed: ${(err as Error).message}`);
      }
    }
    return removed;
  }
}
