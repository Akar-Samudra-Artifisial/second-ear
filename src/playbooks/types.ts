import type { Language } from "../session/types.js";

export interface WhisperRule {
  /** Matched case-insensitively against what the opponent just said. */
  pattern: RegExp;
  whisper: string;
  /** Retention tactic this rule reacts to (lets the keyword fallback label it too). */
  tactic?: TacticCode;
}

/** Retention tactics the coach can name to the caller ("Diskon retensi."). */
export const TACTIC_CODES = ["reason", "guilt", "discount", "pause", "channel-block", "fee", "stall"] as const;
export type TacticCode = (typeof TACTIC_CODES)[number];

export function isTacticCode(value: unknown): value is TacticCode {
  return typeof value === "string" && (TACTIC_CODES as readonly string[]).includes(value);
}

export interface TacticDef {
  code: TacticCode;
  /** Spoken label, exactly 2 words, capitalised: "Diskon retensi" (spoken as "Diskon retensi."). */
  label: string;
  /** What the tactic looks like (for the LLM prompt). */
  description: string;
  /** Recognises the tactic in an opponent line (used when the LLM gives no tactic). */
  pattern: RegExp;
}

/** Items the caller should have before hanging up (closing checklist). */
export type ChecklistItem = "confirmationNumber" | "finalBillingDate" | "writtenConfirmation" | "agentName";
/** Items to collect after the caller accepted a retention offer instead of cancelling. */
export type OfferChecklistItem = "regularPrice" | "promoEndDate" | "offerReference";

/** How the caller reacts to a retention offer (read from the caller's own words). */
export interface CallerStance {
  /** Explicit acceptance: "saya terima", "boleh, saya ambil", "I'll take it". Ignored in negated sentences. */
  accept: RegExp;
  /** Undecided: "Boleh?", "Dicoba dulu.", "maybe". Not an acceptance. */
  hesitant: RegExp;
  /** Back to the original goal: "tidak jadi, saya tetap mau batal". */
  recommit: RegExp;
  /** Offer named in the caller's words (else the agent's latest offer). */
  offerOf: Partial<Record<TacticCode, RegExp>>;
}

/** LLM coach configuration of a playbook (M3), per language. */
export interface CoachBrief {
  /** Scenario-specific coaching guidance for the LLM system prompt. */
  brief: string;
  tactics: TacticDef[];
  stance: CallerStance;
  /** One light acknowledgement right after the caller accepted an offer ("Oke. Pastikan detail penawarannya."). */
  acceptAck: string;
  /** Once, when the caller hesitates on an offer ("Masih mau batal? Tegaskan."). */
  hesitantNudge: string;
  /** A tip pushing the original goal (dropped once the caller accepted an offer). */
  cancelWords: RegExp;
  /** Spoken name of each offer-checklist item. */
  offerChecklist: Record<OfferChecklistItem, string>;
  /**
   * Sentence that wraps the call up (goodbye, "anything else I can help with", "it's cancelled").
   * Only counts in a non-negated sentence; a newly given confirmation number also counts as closing.
   */
  closingSignal: RegExp;
  /**
   * Sentence CLAIMING the cancellation was done (non-negated). Only picks the closing checklist
   * variant; the ledger counts the goal as reached only once a confirmation number was given.
   */
  cancelledWhen: RegExp;
  /** Spoken name of each checklist item, in checklist order. */
  checklist: Record<ChecklistItem, string>;
  /** "Sebelum tutup, minta" + items. */
  checklistPrefix: string;
  /** Joins the last two checklist items ("dan" / "and"). */
  and: string;
  /** Closing signal and everything collected. */
  checklistDone: string;
  /** Closing signal but nothing says the goal was reached. */
  notCancelled: string;
}

export interface FallbackStep {
  line: string;
  /** Matches an opponent line that already performed this step (must match `line` itself). */
  covers: RegExp;
}

/** Every spoken string of a playbook, for one language. */
export interface PlaybookStrings {
  title: string;
  intake: {
    /** ConversationRelay welcomeGreeting of the intake leg. */
    greeting: string;
    /** Said (via <Say>) right before the caller is dropped into the conference. */
    connecting: string;
    /** Used when the caller says nothing useful. */
    defaultGoal: string;
  };
  opponent: {
    name: string;
    company: string;
    greeting: string;
    /** System prompt for the LLM-driven mock opponent. */
    persona: string;
    /**
     * Retention tactics in order, used when the LLM is unavailable. `covers` recognises an opponent
     * line (scripted or LLM) that already did this step, so the fallback moves past it instead of
     * repeating a question that was already asked and answered.
     */
    fallbackSteps: FallbackStep[];
    /** Final line before the mock hangs up. */
    closingLine: string;
    /**
     * Short hold phrase spoken when the LLM reply is late (not coached, must not match any
     * `fallbackSteps[].covers`), so the caller does not sit in silence.
     */
    fillerLine: string;
  };
  coach: {
    greeting: string;
    rules: WhisperRule[];
    defaultWhisper: string;
    /**
     * Opponent line meaning the goal was reached or the call is wrapping up (confirmation number
     * given, goodbye). After it, the generic default whisper is no longer sent.
     */
    doneWhen: RegExp;
    /** LLM coach (M3): tactic labels, closing checklist. */
    llm: CoachBrief;
  };
  /** Spoken recap at the end of the call + receipt texts (M4). */
  receipt: ReceiptStrings;
  /** Played to a real (PSTN) counterpart before they join. Always on. */
  disclosure: string;
  sessionEnded: string;
}

export type ReceiptOutcome = "cancelled" | "accepted-offer" | "unresolved";

/** Facts a receipt can list as commitments (ledger text fields). */
export type CommitmentKind =
  | "confirmationNumber"
  | "finalBillingDate"
  | "writtenConfirmation"
  | "agentName"
  | "deadline"
  | "regularPrice"
  | "promoEndDate"
  | "offerReference";

/**
 * Receipt + spoken recap texts. Placeholders: {company} {agent} {offer} {tactics} {code} {host}
 * and the commitment kinds ({confirmationNumber}, {promoEndDate}, …).
 */
export interface ReceiptStrings {
  /** Deterministic summary per outcome (used when the LLM summary is off or fails). */
  summary: Record<ReceiptOutcome, string>;
  /** Label of each commitment on the receipt page. */
  labels: Record<CommitmentKind, string>;
  /** Spoken name of an accepted offer ("diskon"). */
  offers: Partial<Record<TacticCode, string>>;
  recap: {
    intro: string;
    cancelled: string;
    finalBillingDate: string;
    writtenConfirmation: string;
    agentName: string;
    accepted: string;
    promoEndDate: string;
    /** Promo end date and price afterwards in one point. */
    promoThen: string;
    regularPrice: string;
    offerReference: string;
    unresolved: string;
    tactics: string;
    /** Receipt code, spelled out (said twice) + where to open it. */
    code: string;
  };
}

export interface Playbook {
  id: string;
  /** After this many opponent replies the mock wraps up and hangs up. */
  maxOpponentTurns: number;
  strings: Record<Language, PlaybookStrings>;
}
