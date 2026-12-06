import { randomInt } from "node:crypto";
import { emptyLedger, observeCallerLine, observeOpponentLine, occursIn, sentences, type Ledger } from "../coach/ledger.js";
import { getPlaybook, playbookStrings } from "../playbooks/index.js";
import type { CommitmentKind, PlaybookStrings, ReceiptOutcome, TacticCode } from "../playbooks/types.js";
import type { Language, Speaker, TranscriptLine } from "../session/types.js";

/** Receipt code alphabet: no 0/O, 1/I/L (easy to say and to type). 31^6 ≈ 887 million codes. */
export const RECEIPT_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const RECEIPT_CODE_LENGTH = 6;
const CODE_PATTERN = new RegExp(`^[${RECEIPT_CODE_ALPHABET}]{${RECEIPT_CODE_LENGTH}}$`);

/** Default model of the optional receipt summary (`RECEIPT_MODEL`). */
export const DEFAULT_RECEIPT_MODEL = "claude-sonnet-5-5";
export const RECEIPT_SUMMARY_TIMEOUT_MS = 12_000;
const MAX_COMMITMENTS = 8;
const MAX_FIELD_CHARS = 80;
const MAX_SUMMARY_CHARS = 400;

export function newReceiptCode(): string {
  let code = "";
  for (let i = 0; i < RECEIPT_CODE_LENGTH; i += 1) code += RECEIPT_CODE_ALPHABET[randomInt(RECEIPT_CODE_ALPHABET.length)];
  return code;
}

/** "k7m-4q2 " -> "K7M4Q2"; undefined when it cannot be a receipt code. */
export function normalizeReceiptCode(raw: string | undefined): string | undefined {
  if (typeof raw !== "string" || raw.length > 20) return undefined;
  const code = raw.replace(/[\s-]/g, "").toUpperCase();
  return CODE_PATTERN.test(code) ? code : undefined;
}

export interface Commitment {
  kind: CommitmentKind | "other";
  /** What it is ("Nomor konfirmasi pembatalan"). */
  what: string;
  /** The value exactly as found in the agent's words. */
  value: string;
  /** Deadline/date attached to it (also from the agent's words). */
  deadline?: string;
  /** Sentence of the agent that states it. */
  quote: string;
  /** Seconds since the call started. */
  atSec: number;
  source: "ledger" | "llm";
}

export interface TimelineEntry {
  atSec: number;
  speaker: Speaker;
  text: string;
  tactic?: TacticCode;
}

export interface ReceiptTactic {
  code: TacticCode;
  label: string;
  atSec: number;
}

/** What /r/:code shows. Never contains a phone number, CallSid or session id. */
export interface Receipt {
  version: 1;
  code: string;
  language: Language;
  playbookId: string;
  title: string;
  counterpart: { name: string; company: string };
  createdAt: number;
  durationSec: number;
  outcome: ReceiptOutcome;
  acceptedOffer?: TacticCode;
  commitments: Commitment[];
  tactics: ReceiptTactic[];
  timeline: TimelineEntry[];
  summary: string;
  summarySource: "deterministic" | "llm";
}

export interface ReceiptInput {
  code: string;
  language: Language;
  playbookId: string;
  transcript: readonly TranscriptLine[];
  /** The live coach ledger; rebuilt from the transcript when absent. */
  ledger?: Ledger;
  now?: number;
}

/** Order of the commitments on the receipt, per outcome. */
const ORDER: Record<ReceiptOutcome, readonly CommitmentKind[]> = {
  cancelled: ["confirmationNumber", "finalBillingDate", "writtenConfirmation", "deadline", "agentName"],
  "accepted-offer": ["offerReference", "promoEndDate", "regularPrice", "deadline", "writtenConfirmation", "agentName"],
  unresolved: ["confirmationNumber", "finalBillingDate", "deadline", "writtenConfirmation", "agentName"],
};

/** Call part of the transcript (from the counterpart's first line; the intake goal is not part of it). */
function callLines(transcript: readonly TranscriptLine[]): TranscriptLine[] {
  const first = transcript.findIndex((l) => l.speaker === "opponent");
  return first < 0 ? [] : transcript.slice(first);
}

/** Deterministic ledger from the transcript (same rules as the live coach, without the LLM). */
export function ledgerFromTranscript(strings: PlaybookStrings, lines: readonly TranscriptLine[]): Ledger {
  const ledger = emptyLedger();
  const brief = strings.coach.llm;
  for (const line of lines) {
    if (line.speaker === "user") observeCallerLine(ledger, brief, line.text);
    else if (line.speaker === "opponent") observeOpponentLine(ledger, brief, line.text);
  }
  return ledger;
}

/**
 * Anti-hallucination: the first agent line that literally contains `value` (same rule as the
 * ledger's LLM updates), with the sentence that states it. Undefined = never said by the agent.
 */
export function findInAgentLines(
  value: string,
  lines: readonly TranscriptLine[],
  t0: number,
): { quote: string; atSec: number } | undefined {
  for (const line of lines) {
    if (line.speaker !== "opponent" || !occursIn(value, line.text)) continue;
    const quote = sentences(line.text).find((s) => occursIn(value, s)) ?? line.text;
    return { quote, atSec: secondsSince(t0, line.at) };
  }
  return undefined;
}

const secondsSince = (t0: number, at: number): number => Math.max(0, Math.round((at - t0) / 1000));

export function fill(template: string, values: Record<string, string | undefined>): string {
  return template.replace(/\{(\w+)\}/g, (_m, key: string) => values[key] ?? "");
}

/** Deterministic receipt: outcome, verified commitments, tactics and timeline. No LLM. */
export function buildReceipt(input: ReceiptInput): Receipt {
  const strings = playbookStrings(input.playbookId, input.language);
  const lines = callLines(input.transcript);
  const t0 = lines[0]?.at ?? input.now ?? Date.now();
  const tEnd = lines.at(-1)?.at ?? t0;
  const ledger = input.ledger ?? ledgerFromTranscript(strings, lines);
  const brief = strings.coach.llm;

  const verified = (kind: CommitmentKind): Commitment | undefined => {
    const value = ledger[kind];
    if (!value) return undefined;
    const found = findInAgentLines(value, lines, t0);
    if (!found) return undefined;
    return { kind, what: strings.receipt.labels[kind], value, ...found, source: "ledger" };
  };

  const accepted = ledger.outcome === "accepted-offer";
  const cancelled = !accepted && ledger.cancelled && Boolean(verified("confirmationNumber"));
  const outcome: ReceiptOutcome = accepted ? "accepted-offer" : cancelled ? "cancelled" : "unresolved";
  const commitments = ORDER[outcome].map(verified).filter((c): c is Commitment => Boolean(c));

  const timeline: TimelineEntry[] = lines.map((line) => {
    // Tactic tagged live by the coach; else a playbook pattern for a tactic the ledger saw.
    const tactic =
      line.speaker === "opponent"
        ? (line.tactic ?? brief.tactics.find((t) => ledger.offersMade.includes(t.code) && t.pattern.test(line.text))?.code)
        : undefined;
    return { atSec: secondsSince(t0, line.at), speaker: line.speaker, text: line.text, ...(tactic ? { tactic } : {}) };
  });
  const tactics: ReceiptTactic[] = [];
  for (const entry of timeline) {
    if (!entry.tactic || tactics.some((t) => t.code === entry.tactic)) continue;
    const def = brief.tactics.find((t) => t.code === entry.tactic);
    if (def) tactics.push({ code: def.code, label: def.label, atSec: entry.atSec });
  }

  const agent = commitments.find((c) => c.kind === "agentName")?.value ?? strings.opponent.name;
  const offer = (ledger.acceptedOffer && strings.receipt.offers[ledger.acceptedOffer]) || strings.receipt.offers.discount || "";
  return {
    version: 1,
    code: input.code,
    language: input.language,
    playbookId: getPlaybook(input.playbookId).id,
    title: strings.title,
    counterpart: { name: strings.opponent.name, company: strings.opponent.company },
    createdAt: input.now ?? Date.now(),
    durationSec: secondsSince(t0, tEnd),
    outcome,
    ...(accepted && ledger.acceptedOffer ? { acceptedOffer: ledger.acceptedOffer } : {}),
    commitments,
    tactics,
    timeline,
    summary: fill(strings.receipt.summary[outcome], { agent, company: strings.opponent.company, offer }),
    summarySource: "deterministic",
  };
}

// ---------------------------------------------------------------------------------------------
// Optional LLM summary (RECEIPT_MODEL, default claude-sonnet-5-5)

export interface ReceiptLlmRequest {
  system: string;
  user: string;
  signal: AbortSignal;
}

export interface ReceiptLlm {
  /** Returns the model's JSON answer (object or JSON string, unvalidated). */
  summarize(req: ReceiptLlmRequest): Promise<unknown>;
}

/** JSON schema of the model's answer (structured output). */
export const RECEIPT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    summary: { type: "string", description: "At most 2 short sentences, second person, in the session language." },
    commitments: {
      type: "array",
      description: "Things the AGENT committed to or stated as fact (numbers, dates, prices, channels).",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          what: { type: "string", description: "Short label, session language." },
          value: { type: "string", description: "Copied verbatim from the agent's words." },
          deadline: { type: "string", description: "Date/deadline copied verbatim from the agent's words, or empty." },
        },
        required: ["what", "value", "deadline"],
      },
    },
  },
  required: ["summary", "commitments"],
};

const LANGUAGE_NAMES: Record<Language, string> = { "en-US": "English", "id-ID": "Indonesian (Bahasa Indonesia)" };
const SPEAKER_LABEL: Record<Speaker, string> = { opponent: "Agent", user: "Caller", coach: "Coach (whisper)" };

export function receiptPrompt(receipt: Receipt): { system: string; user: string } {
  const system = [
    "You write the receipt of a practice phone call between a caller and a retention agent (a bot).",
    `Write in ${LANGUAGE_NAMES[receipt.language]}.`,
    "Only use facts stated in the transcript. Never invent numbers, dates, prices or names.",
    "Commitments: only what the AGENT said; copy each value and deadline verbatim from the agent's words.",
    "Answer with JSON only: { summary, commitments: [{ what, value, deadline }] } (deadline \"\" when none).",
  ].join("\n");
  const user = [
    `Scenario: ${receipt.title}. Outcome: ${receipt.outcome}${receipt.acceptedOffer ? ` (${receipt.acceptedOffer})` : ""}.`,
    `Facts already verified: ${JSON.stringify(receipt.commitments.map((c) => ({ what: c.what, value: c.value })))}`,
    "Transcript:",
    ...receipt.timeline.filter((l) => l.speaker !== "coach").map((l) => `${SPEAKER_LABEL[l.speaker]}: ${l.text}`),
  ].join("\n");
  return { system, user };
}

/** Tokens with a digit ("FF-4821", "Rp350.000", "31") must come from the call itself. */
const FIGURE = /[\p{L}$]*-?\d[\p{L}\p{N}.,:/-]*/gu;

/** Summary/commitments the model returned, with anything not literally in the call removed. */
export function validateReceiptOutput(
  raw: unknown,
  receipt: Receipt,
): { summary?: string; commitments: Commitment[]; rejected: string[] } {
  const input = typeof raw === "string" ? (JSON.parse(raw) as unknown) : raw;
  if (!input || typeof input !== "object") throw new Error("receipt output is not an object");
  const o = input as Record<string, unknown>;
  const rejected: string[] = [];
  const lines: TranscriptLine[] = receipt.timeline.map((l) => ({ speaker: l.speaker, text: l.text, at: l.atSec * 1000 }));
  const callText = receipt.timeline.filter((l) => l.speaker !== "coach").map((l) => l.text).join(" ");

  let summary: string | undefined;
  if (typeof o.summary === "string") {
    const clean = o.summary.replace(/\s+/g, " ").trim();
    const figures = (clean.match(FIGURE) ?? []).map((f) => f.replace(/[.,:/-]+$/, ""));
    const unknown = figures.filter((f) => !occursIn(f, callText));
    if (!clean || clean.length > MAX_SUMMARY_CHARS) rejected.push("summary (empty or too long)");
    else if (unknown.length > 0) rejected.push(`summary (figures not in the call: ${unknown.join(", ")})`);
    else summary = clean;
  }

  const commitments: Commitment[] = [];
  const known = [...receipt.commitments];
  if (Array.isArray(o.commitments)) {
    for (const item of o.commitments) {
      if (!item || typeof item !== "object") continue;
      const { what, value, deadline } = item as Record<string, unknown>;
      if (typeof what !== "string" || typeof value !== "string") continue;
      const w = what.trim();
      const v = value.trim();
      const d = typeof deadline === "string" ? deadline.trim() : "";
      if (!w || !v || w.length > MAX_FIELD_CHARS || v.length > MAX_FIELD_CHARS || d.length > MAX_FIELD_CHARS) continue;
      // Already on the receipt (same value either way round): skip quietly.
      if (known.some((c) => occursIn(v, c.value) || occursIn(c.value, v))) continue;
      const found = findInAgentLines(v, lines, 0);
      if (!found || (d && !findInAgentLines(d, lines, 0))) {
        rejected.push(`commitment "${v}"${d ? ` / "${d}"` : ""} (not in the agent's words)`);
        continue;
      }
      const c: Commitment = { kind: "other", what: w, value: v, ...(d ? { deadline: d } : {}), ...found, source: "llm" };
      commitments.push(c);
      known.push(c);
    }
  }
  return { ...(summary ? { summary } : {}), commitments, rejected };
}

/**
 * Enrich a deterministic receipt with the LLM summary (+ extra verified commitments). Any error,
 * timeout or hallucinated figure keeps the deterministic text. Never throws.
 */
export async function summarizeReceipt(
  receipt: Receipt,
  llm: ReceiptLlm | undefined,
  opts: { timeoutMs?: number; log?: (message: string) => void } = {},
): Promise<Receipt> {
  if (!llm) return receipt;
  const timeoutMs = opts.timeoutMs ?? RECEIPT_SUMMARY_TIMEOUT_MS;
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`timeout after ${timeoutMs} ms`));
      controller.abort();
    }, timeoutMs);
  });
  try {
    const raw = await Promise.race([llm.summarize({ ...receiptPrompt(receipt), signal: controller.signal }), timeout]);
    const out = validateReceiptOutput(raw, receipt);
    if (out.rejected.length > 0) opts.log?.(`receipt LLM output rejected: ${out.rejected.join("; ")}`);
    const commitments = [...receipt.commitments, ...out.commitments].slice(0, MAX_COMMITMENTS);
    if (!out.summary) return { ...receipt, commitments };
    return { ...receipt, commitments, summary: out.summary, summarySource: "llm" };
  } catch (err) {
    opts.log?.(`receipt summary failed, deterministic fallback: ${(err as Error).message}`);
    return receipt;
  } finally {
    clearTimeout(timer);
  }
}
