import { playbookStrings } from "../playbooks/index.js";
import type { CommitmentKind, PlaybookStrings } from "../playbooks/types.js";
import { speechDurationMs } from "../relay/protocol.js";
import type { Session } from "../session/types.js";
import { buildReceipt, fill, summarizeReceipt, type Receipt, type ReceiptLlm } from "./builder.js";
import type { ReceiptStore } from "./store.js";

/** The recap (receipt build + speech) never keeps the call open longer than this. */
export const RECAP_MAX_MS = 25_000;
/** Pause after the recap's estimated speech before the conference is closed. */
export const RECAP_GRACE_MS = 1_500;
export const MAX_RECAP_POINTS = 3;

/** Codes the recap spells out character by character. */
const SPELLED: ReadonlySet<CommitmentKind> = new Set(["confirmationNumber", "offerReference"]);

/** "K7M4Q2" -> "K, 7, M, 4, Q, 2" (one TTS beat per character). Dashes/spaces dropped. */
export function spellCode(code: string, separator = ", "): string {
  return [...code.replace(/[\s-]/g, "")].join(separator);
}

/**
 * At most {@link MAX_RECAP_POINTS} spoken outcome points, only from the receipt's verified
 * commitments: cancelled -> number, final bill, written confirmation (or agent);
 * accepted offer -> which offer, promo end (+ price after), reference; else "not confirmed" + tactics.
 */
export function recapPoints(receipt: Receipt, strings: PlaybookStrings): string[] {
  const r = strings.receipt.recap;
  const value = (kind: CommitmentKind): string | undefined => {
    const v = receipt.commitments.find((c) => c.kind === kind)?.value;
    return v && SPELLED.has(kind) ? spellCode(v, " ") : v;
  };
  const point = (template: string, kind: CommitmentKind): string | undefined => {
    const v = value(kind);
    return v ? fill(template, { [kind]: v }) : undefined;
  };
  let points: Array<string | undefined>;
  if (receipt.outcome === "cancelled") {
    points = [
      point(r.cancelled, "confirmationNumber"),
      point(r.finalBillingDate, "finalBillingDate"),
      point(r.writtenConfirmation, "writtenConfirmation") ?? point(r.agentName, "agentName"),
    ];
  } else if (receipt.outcome === "accepted-offer") {
    const offer = (receipt.acceptedOffer && strings.receipt.offers[receipt.acceptedOffer]) || strings.receipt.offers.discount || "";
    const end = value("promoEndDate");
    const price = value("regularPrice");
    const promo = end && price ? fill(r.promoThen, { promoEndDate: end, regularPrice: price }) : end ? fill(r.promoEndDate, { promoEndDate: end }) : price ? fill(r.regularPrice, { regularPrice: price }) : undefined;
    points = [fill(r.accepted, { offer }), promo, point(r.offerReference, "offerReference")];
  } else {
    const labels = receipt.tactics.map((t) => t.label.toLowerCase()).join(", ");
    points = [r.unresolved, labels ? fill(r.tactics, { tactics: labels }) : undefined];
  }
  return points.filter((p): p is string => Boolean(p)).slice(0, MAX_RECAP_POINTS);
}

/** Extra TTS time per spelled-out character ("K, 7, M": each is its own beat + pause). */
export const SPELLED_CHAR_MS = 300;
/** Margin for building/storing the receipt before the recap starts. */
const RECAP_SETUP_MS = 1_000;

/**
 * Estimated TTS duration of a recap: words at the normal rate plus {@link SPELLED_CHAR_MS} for
 * every spelled character (single letter/digit token).
 */
export function recapDurationMs(text: string): number {
  const spelled = text.split(/[\s,.:]+/).filter((t) => /^[\p{L}\p{N}]$/u.test(t)).length;
  return speechDurationMs(text) + spelled * SPELLED_CHAR_MS;
}

/**
 * Intro + points + receipt code (spelled, said twice) + where to open it. When the estimate does
 * not fit {@link RECAP_MAX_MS}, outcome points are dropped from the end first; the code spelling
 * is never shortened.
 */
export function recapText(receipt: Receipt, strings: PlaybookStrings, host: string): string {
  const r = strings.receipt.recap;
  const code = fill(r.code, { code: spellCode(receipt.code), host: host.replace(/^https?:\/\//, "") });
  const points = recapPoints(receipt, strings);
  const budget = RECAP_MAX_MS - RECAP_GRACE_MS - RECAP_SETUP_MS;
  let text = [r.intro, ...points, code].join(" ");
  while (points.length > 0 && recapDurationMs(text) > budget) {
    points.pop();
    text = [r.intro, ...points, code].join(" ");
  }
  return text;
}

export interface RecapResult {
  code: string;
  text: string;
  /** How long to keep the call open for the recap (<= RECAP_MAX_MS since the start). */
  waitMs: number;
}

export interface RecapServiceOptions {
  receipts: ReceiptStore;
  /** Speaks the recap to the caller (coach leg); false = could not be spoken. */
  speak: (sessionId: string, text: string) => boolean;
  /** Optional LLM summary, added to the stored receipt in the background. */
  llm?: ReceiptLlm;
  summaryTimeoutMs?: number;
  now?: () => number;
}

/**
 * End of the call: build + store the deterministic receipt, speak the recap right away (the
 * caller does not wait for an LLM), then enrich the stored receipt with the LLM summary.
 */
export class RecapService {
  /** Background summaries still running (tests/scripts can await them). */
  readonly pending = new Set<Promise<void>>();

  constructor(private readonly opts: RecapServiceOptions) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /** Undefined when there is nothing to recap, it already ran, or the coach could not speak it. */
  async run(session: Session, host: string): Promise<RecapResult | undefined> {
    if (session.receiptCode || !session.transcript.some((l) => l.speaker === "opponent")) return undefined;
    const started = this.now();
    const code = await this.opts.receipts.freshCode();
    session.receiptCode = code;
    const receipt = buildReceipt({
      code,
      language: session.language,
      playbookId: session.playbookId,
      transcript: session.transcript,
      ...(session.ledger ? { ledger: session.ledger } : {}),
      now: started,
    });
    await this.opts.receipts.save(receipt);
    console.log(`[recap ${session.id}] receipt stored (outcome=${receipt.outcome}, ${receipt.commitments.length} commitment(s))`);
    this.enrich(session.id, receipt);
    const strings = playbookStrings(session.playbookId, session.language);
    const text = recapText(receipt, strings, host);
    if (!this.opts.speak(session.id, text)) return undefined;
    const budget = RECAP_MAX_MS - (this.now() - started);
    return { code, text, waitMs: Math.max(0, Math.min(budget, recapDurationMs(text) + RECAP_GRACE_MS)) };
  }

  private enrich(sessionId: string, receipt: Receipt): void {
    const llm = this.opts.llm;
    if (!llm) return;
    const job = summarizeReceipt(receipt, llm, {
      ...(this.opts.summaryTimeoutMs ? { timeoutMs: this.opts.summaryTimeoutMs } : {}),
      log: (m) => console.warn(`[recap ${sessionId}] ${m}`),
    })
      .then(async (enriched) => {
        if (enriched !== receipt) await this.opts.receipts.save(enriched);
      })
      .catch((err: unknown) => console.error(`[recap ${sessionId}] saving the summary failed: ${(err as Error).message}`))
      .finally(() => this.pending.delete(job));
    this.pending.add(job);
  }
}
