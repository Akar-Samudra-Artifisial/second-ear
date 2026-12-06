import type { ChecklistItem, CoachBrief, OfferChecklistItem, TacticCode } from "../playbooks/types.js";

/** Facts the counterpart stated during the call (what the caller can walk away with). */
export interface Ledger {
  confirmationNumber?: string;
  finalBillingDate?: string;
  /** How the confirmation will reach the caller in writing (e.g. "email"). */
  writtenConfirmation?: string;
  agentName?: string;
  /** Any deadline or effective date the counterpart mentioned. */
  deadline?: string;
  /** The counterpart said the cancellation was done. */
  cancelled: boolean;
  /** Retention tactics the counterpart used, in order of first use. */
  offersMade: TacticCode[];
  /** The caller explicitly accepted a retention offer (their decision; the coach stops pushing). */
  outcome?: "accepted-offer";
  /** Which offer was accepted. */
  acceptedOffer?: TacticCode;
  /** Price once the promo ends. */
  regularPrice?: string;
  /** When the promo ends / the price returns to normal. */
  promoEndDate?: string;
  /** Confirmation/reference number of the accepted offer (not a cancellation). */
  offerReference?: string;
}

/** Ledger fields the LLM may fill via `ledgerUpdates`. */
export const LEDGER_TEXT_FIELDS = [
  "confirmationNumber",
  "finalBillingDate",
  "writtenConfirmation",
  "agentName",
  "deadline",
  "regularPrice",
  "promoEndDate",
  "offerReference",
] as const;
export type LedgerTextField = (typeof LEDGER_TEXT_FIELDS)[number];

export const CHECKLIST_ORDER: readonly ChecklistItem[] = ["confirmationNumber", "finalBillingDate", "writtenConfirmation", "agentName"];
export const OFFER_CHECKLIST_ORDER: readonly OfferChecklistItem[] = ["regularPrice", "promoEndDate", "offerReference"];

export function emptyLedger(): Ledger {
  return { cancelled: false, offersMade: [] };
}

const CONFIRMATION_CONTEXT = /konfirmasi|confirmation|referensi|reference|tiket|ticket/i;
/** "FF-4821", "FF 4821", "FF4821". */
const CODE_PLAIN = /\b([A-Z]{1,4})[-\s]?(\d{3,8})\b/;
/** TTS spelling: "F F 4 8 2 1". */
const CODE_SPELLED = /\b((?:[A-Z]\s){1,4})((?:\d\s?){3,8})\b/;
const BILLING_DATE =
  /(?:tagihan|pembayaran|billing|charge|berlaku|efektif|effective)[^.!?]*?(?:tanggal|date is|on)\s+(?:the\s+)?(\d{1,2}(?:st|nd|rd|th)?(?:\s+(?:Januari|Februari|Maret|April|Mei|Juni|Juli|Agustus|September|Oktober|November|Desember|January|February|March|May|June|July|August|October|December))?)/i;
/** We/I (or a future passive) send something: "saya kirim", "akan dikirim", "I'll email", "will be sent". */
const WRITTEN_SEND =
  /\b(?:(?:kami|saya)\s+(?:akan\s+|segera\s+)?(?:kirim|kirimkan|kirimi|emailkan)|(?:akan|segera|untuk)\s+(?:segera\s+)?dikirim(?:kan)?|(?:I|we)(?:'ll| will| am going to|'m going to| have| just| already)\s+(?:send|sent|email|emailed|text|texted)|will be (?:sent|emailed|texted)|you(?:'ll| will) (?:receive|get) (?:an? )?(?:email|e-mail|text|sms))\b/i;
const WRITTEN_CHANNEL = /\b(e-?mail|surel|sms)\b/i;
/** Conditions or obligations on the caller ("if you visit…", "Anda harus kirim email…"): not a promise to send. */
const WRITTEN_NOT_PROMISE = /\b(?:jika|kalau|apabila|bila|asalkan|if|unless|once you|after you|harus|wajib|perlu|must|need to|have to)\b/i;
const AGENT_NAME = /\b(?:[Ss]aya|[Nn]ama saya|[Tt]his is|[Mm]y name is|I'm|I am)\s+([A-Z][a-z]{1,20})\b/;
const NOT_NAMES = new Set(["Sorry", "Afraid", "Happy", "Glad", "Here", "Just", "Paham", "Mengerti", "Proses", "Catat"]);

/** Negation / restriction: "can't be cancelled by phone", "belum bisa", "hanya bisa di cabang", "only in person". */
const NEGATION = /(?:\b(?:can't|cannot|can not|won't|wouldn't|don't|doesn't|isn't|aren't|not|unable|only|belum|tidak|tak|bukan|hanya)\b)|\bcan'?t\b/i;
/** Idioms that contain a negation word but are not one ("tidak masalah", "no problem"). */
const NOT_NEGATION = /\b(?:tidak|tak)\s+(?:masalah|apa-apa|apa apa)\b|\b(?:no|not a) problem\b/gi;

/** Sentences of a spoken line (keeps "Rp250.000" in one piece). */
export function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function isNegated(sentence: string): boolean {
  return NEGATION.test(sentence.replace(NOT_NEGATION, " "));
}

/** `pattern` matches a sentence of `text` that is not negated/restricted. */
export function affirms(pattern: RegExp, text: string): boolean {
  return sentences(text).some((s) => pattern.test(s) && !isNegated(s));
}

/**
 * Confirmation code in an opponent line, normalised to "FF-4821": only from an affirmative
 * sentence that talks about a confirmation/reference ("only in person" or "belum ada" do not count).
 */
export function extractConfirmationNumber(text: string): string | undefined {
  for (const s of sentences(text)) {
    if (!CONFIRMATION_CONTEXT.test(s) || isNegated(s)) continue;
    const spelled = CODE_SPELLED.exec(s);
    if (spelled?.[1] && spelled[2]) return `${spelled[1].replace(/\s/g, "")}-${spelled[2].replace(/\s/g, "")}`;
    const plain = CODE_PLAIN.exec(s);
    if (plain?.[1] && plain[2]) return `${plain[1]}-${plain[2]}`;
  }
  return undefined;
}

/** Channel of an affirmative promise to send the confirmation in writing ("saya kirim ke email Anda"). */
export function extractWrittenConfirmation(text: string): string | undefined {
  for (const s of sentences(text)) {
    if (!WRITTEN_SEND.test(s) || isNegated(s) || WRITTEN_NOT_PROMISE.test(s)) continue;
    const channel = WRITTEN_CHANNEL.exec(s)?.[1]?.toLowerCase();
    if (channel) return channel.replace("e-mail", "email");
  }
  return undefined;
}

const MONTHS =
  "Januari|Februari|Maret|April|Mei|Juni|Juli|Agustus|September|Oktober|November|Desember|January|February|March|May|June|July|August|October|December";
const REGULAR_PRICE_CONTEXT = /harga (?:normal|reguler|kembali)|(?:harga|tarif) normal|kembali (?:ke )?(?:harga|tarif)|regular price|normal price|full price|back to/i;
const AMOUNT = /((?:Rp\.?\s?)\d[\d.,]*(?:\s?(?:ribu|juta))?|\d[\d.,]*\s?(?:ribu|juta|rupiah)|\$\s?\d[\d.,]*|\d[\d.,]*\s?dollars?)/i;
const PROMO_END_CONTEXT = /kembali normal|berakhir|sampai|hingga|berlaku s|until|ends?\b|through|back to/i;
const DATE_TOKEN = new RegExp(
  `(\\d{1,2}\\s+(?:${MONTHS})(?:\\s+\\d{4})?|(?:${MONTHS})\\s+\\d{1,2}(?:st|nd|rd|th)?|(?:bulan\\s+)?(?:${MONTHS})(?:\\s+\\d{4})?|tanggal\\s+\\d{1,2}(?:\\s+(?:${MONTHS}))?|akhir\\s+bulan(?:\\s+(?:${MONTHS}|depan|ini))?)`,
  "i",
);

/** Price after the promo ("setelah itu harga kembali normal Rp350.000"). */
export function extractRegularPrice(text: string): string | undefined {
  for (const s of sentences(text)) {
    if (!REGULAR_PRICE_CONTEXT.test(s) || isNegated(s)) continue;
    const amount = AMOUNT.exec(s)?.[1];
    if (amount) return amount.trim().replace(/[.,]$/, "");
  }
  return undefined;
}

/** When the promo ends / the price returns to normal ("berlaku sampai 31 Maret"). */
export function extractPromoEndDate(text: string): string | undefined {
  for (const s of sentences(text)) {
    if (!PROMO_END_CONTEXT.test(s) || isNegated(s)) continue;
    const date = DATE_TOKEN.exec(s)?.[1];
    if (date) return date.trim();
  }
  return undefined;
}

export type StanceEvent = "accepted" | "hesitant" | "recommitted";

/**
 * Reads the caller's own words for a decision about a retention offer and updates the ledger:
 * an explicit acceptance sets `outcome = "accepted-offer"` (+ which offer); going back to the
 * goal ("tidak jadi, saya tetap mau batal") clears it. Hesitation ("Boleh?") changes nothing.
 */
export function observeCallerLine(ledger: Ledger, brief: CoachBrief, text: string): StanceEvent | undefined {
  const { stance } = brief;
  if (ledger.cancelled) return undefined;
  if (stance.recommit.test(text) && !affirms(stance.accept, text)) {
    if (ledger.outcome !== "accepted-offer") return undefined;
    delete ledger.outcome;
    delete ledger.acceptedOffer;
    return "recommitted";
  }
  const offered = ledger.offersMade.filter((t) => t === "discount" || t === "pause");
  if (affirms(stance.accept, text) && offered.length > 0) {
    if (ledger.outcome === "accepted-offer") return undefined;
    const named = (Object.entries(stance.offerOf) as Array<[TacticCode, RegExp]>).find(([, re]) => re.test(text))?.[0];
    ledger.outcome = "accepted-offer";
    ledger.acceptedOffer = named ?? offered.at(-1);
    return "accepted";
  }
  if (stance.hesitant.test(text.trim()) && offered.length > 0 && ledger.outcome !== "accepted-offer") return "hesitant";
  return undefined;
}

/**
 * Deterministic fact extraction from one opponent line (safety net next to the LLM's
 * `ledgerUpdates`). Mutates and returns `ledger`; existing facts are not overwritten.
 * `cancelled` becomes true only once a confirmation number was extracted from the agent's words.
 */
export function observeOpponentLine(ledger: Ledger, brief: CoachBrief, text: string): Ledger {
  const code = extractConfirmationNumber(text);
  // After the caller accepted an offer, a code is the offer's reference, not a cancellation.
  if (ledger.outcome === "accepted-offer") ledger.offerReference ??= code;
  else ledger.confirmationNumber ??= code;
  ledger.regularPrice ??= extractRegularPrice(text);
  ledger.promoEndDate ??= extractPromoEndDate(text);
  if (!ledger.finalBillingDate) {
    const date = BILLING_DATE.exec(text)?.[1];
    if (date) ledger.finalBillingDate = date;
  }
  ledger.writtenConfirmation ??= extractWrittenConfirmation(text);
  if (!ledger.agentName) {
    const name = AGENT_NAME.exec(text)?.[1];
    if (name && !NOT_NAMES.has(name)) ledger.agentName = name;
  }
  if (ledger.confirmationNumber) ledger.cancelled = true;
  for (const tactic of brief.tactics) {
    if (tactic.pattern.test(text) && !ledger.offersMade.includes(tactic.code)) ledger.offersMade.push(tactic.code);
  }
  return ledger;
}

const SEPARATOR = /[\s\-–—.,:;'"]/;
const squash = (s: string): string => s.toLowerCase().replace(/[\s\-–—.,:;'"]/g, "");
const isDigit = (ch: string | undefined): boolean => ch !== undefined && ch >= "0" && ch <= "9";

/**
 * Anti-hallucination rule shared by the ledger and the receipt: `value` literally occurs in `text`
 * (case/space/dash/punctuation-insensitive, so "FF-4821" matches "F F 4 8 2 1"). Empty never matches.
 * Numbers need digit boundaries in the original text: "5" does not occur in "150" (`(?<!\d)5(?!\d)`).
 */
export function occursIn(value: string, text: string): boolean {
  const needle = squash(value);
  if (!needle) return false;
  // Squashed haystack + index of each kept character in the original text.
  const lower = text.toLowerCase();
  let hay = "";
  const at: number[] = [];
  for (let i = 0; i < lower.length; i += 1) {
    const ch = lower[i]!;
    if (SEPARATOR.test(ch)) continue;
    hay += ch;
    at.push(i);
  }
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) {
    const start = at[i]!;
    const end = at[i + needle.length - 1]!;
    if (isDigit(lower[start]) && isDigit(lower[start - 1])) continue;
    if (isDigit(lower[end]) && isDigit(lower[end + 1])) continue;
    return true;
  }
  return false;
}

/**
 * Apply LLM ledger updates: only known text fields, never overwriting, and only when the value
 * literally occurs in the agent's latest line (case/space/dash-insensitive, so "FF-4821" matches
 * "F F 4 8 2 1"). Never touches `cancelled`. Returns the rejected updates (for logging).
 */
export function applyLedgerUpdates(
  ledger: Ledger,
  updates: ReadonlyArray<{ field: LedgerTextField; value: string }>,
  latest: string,
): Array<{ field: LedgerTextField; value: string }> {
  const rejected: Array<{ field: LedgerTextField; value: string }> = [];
  for (const update of updates) {
    if (ledger[update.field]) continue; // already known (the model often restates old facts)
    if (!occursIn(update.value, latest)) {
      rejected.push(update);
      continue;
    }
    ledger[update.field] = update.value;
  }
  return rejected;
}

export function missingChecklist(ledger: Ledger): ChecklistItem[] {
  return CHECKLIST_ORDER.filter((item) => !ledger[item]);
}

/** Offer checklist (after the caller accepted an offer): price after the promo, end date, reference. */
export function missingOfferChecklist(ledger: Ledger): OfferChecklistItem[] {
  return OFFER_CHECKLIST_ORDER.filter((item) => !ledger[item]);
}

/** Closing-checklist whisper (max 2 items): "Sebelum tutup, minta nomor konfirmasi dan tagihan terakhir." */
export function checklistWhisper(brief: CoachBrief, missing: readonly ChecklistItem[]): string {
  return listWhisper(brief, missing.map((item) => brief.checklist[item]));
}

/** "Sebelum tutup, minta harga normal dan akhir promo." */
export function offerChecklistWhisper(brief: CoachBrief, missing: readonly OfferChecklistItem[]): string {
  return listWhisper(brief, missing.map((item) => brief.offerChecklist[item]));
}

function listWhisper(brief: CoachBrief, items: readonly string[]): string {
  const names = items.slice(0, 2);
  const list = names.length === 2 ? `${names[0]} ${brief.and} ${names[1]}` : (names[0] ?? "");
  return `${brief.checklistPrefix} ${list}.`;
}
