import { pickWhisper } from "../playbooks/index.js";
import { MIN_REPEAT_GAP_TURNS } from "../playbooks/whisper-policy.js";
import { isTacticCode, TACTIC_CODES, type PlaybookStrings, type TacticCode } from "../playbooks/types.js";
import type { Language } from "../session/types.js";
import {
  affirms,
  applyLedgerUpdates,
  checklistWhisper,
  emptyLedger,
  LEDGER_TEXT_FIELDS,
  missingChecklist,
  missingOfferChecklist,
  observeCallerLine,
  observeOpponentLine,
  offerChecklistWhisper,
  type Ledger,
  type LedgerTextField,
  type StanceEvent,
} from "./ledger.js";

/**
 * Max words of a whole whisper, tactic label included (~3 s of TTS, so it ends before the
 * agent's next turn). A tactic label is 2 words ("Diskon retensi."), leaving {@link MAX_TIP_WORDS}.
 */
export const MAX_WHISPER_WORDS = 8;
/** Max words of the tip the model writes (a 2-word label may come on top). */
export const MAX_TIP_WORDS = 6;
/** Turns of transcript the LLM sees. */
export const COACH_CONTEXT_TURNS = 12;
export const COACH_TIMEOUT_MS = 2_500;

export type Priority = 1 | 2 | 3;

export interface CoachLine {
  speaker: "user" | "opponent" | "coach";
  text: string;
}

/** Raw tool input from the model (validated by {@link parseCoachOutput}). */
export interface CoachLlmRequest {
  system: string;
  user: string;
  language: Language;
  signal: AbortSignal;
}

export interface CoachLlm {
  /** Returns the `input` of the forced `coach_decision` tool call (unvalidated). */
  decide(req: CoachLlmRequest): Promise<unknown>;
}

export interface ParsedCoachOutput {
  action: "whisper" | "silent";
  text: string;
  priority: Priority;
  tactic?: TacticCode;
  ledgerUpdates: Array<{ field: LedgerTextField; value: string }>;
}

export type DecisionSource = "llm" | "fallback" | "checklist";

export interface CoachDecision {
  action: "whisper" | "silent";
  /** Final spoken text (with tactic label when a new tactic was named); "" when silent. */
  text: string;
  priority: Priority;
  tactic?: TacticCode;
  source: DecisionSource;
  /** Why silent / why fallback. */
  reason?: string;
  latencyMs: number;
}

/** JSON schema of the forced tool (kept in sync with {@link parseCoachOutput}). */
export const COACH_TOOL = {
  name: "coach_decision",
  description: "Decide whether to whisper one short tip to the caller right now.",
  input_schema: {
    type: "object" as const,
    properties: {
      action: { type: "string", enum: ["whisper", "silent"] },
      text: { type: "string", description: `The tip, at most ${MAX_TIP_WORDS} words, in the session language. Empty when silent.` },
      priority: { type: "integer", enum: [1, 2, 3], description: "1 = urgent (goal at risk), 2 = normal, 3 = nice to have." },
      tactic: { type: "string", enum: [...TACTIC_CODES, "none"], description: "Retention tactic used in the agent's LATEST line, or none." },
      ledgerUpdates: {
        type: "array",
        description: "Facts the agent stated (confirmation number, dates, name, written confirmation channel).",
        items: {
          type: "object",
          properties: {
            field: { type: "string", enum: [...LEDGER_TEXT_FIELDS] },
            value: { type: "string" },
          },
          required: ["field", "value"],
        },
      },
    },
    required: ["action", "text", "priority", "tactic", "ledgerUpdates"],
  },
};

const words = (text: string): string[] => text.trim().split(/\s+/).filter(Boolean);

/** First sentence(s) of `text` that fit in `max` words; hard cut (with a period) as a last resort. */
export function clampWords(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (words(clean).length <= max) return clean;
  const sentences = clean.match(/[^.!?]+[.!?]*/g)?.map((s) => s.trim()) ?? [];
  let out = "";
  for (const s of sentences) {
    const next = out ? `${out} ${s}` : s;
    if (words(next).length > max) break;
    out = next;
  }
  if (out) return out;
  // One long sentence: cut at the last clause boundary (comma/semicolon) that fits, else hard cut.
  const head = words(clean).slice(0, max).join(" ");
  const boundary = Math.max(head.lastIndexOf(","), head.lastIndexOf(";"));
  const clause = boundary > 0 ? head.slice(0, boundary) : "";
  const cut = words(clause).length >= 3 ? clause : head;
  return `${cut.replace(/[,;:]$/, "")}.`;
}

/**
 * Longest prefix of `text` that ends at a sentence or clause boundary (. ! ? , ; :) and fits in
 * `max` words (at least 2 words). Never cuts inside a phrase: undefined when no boundary fits.
 */
export function fitWords(text: string, max: number): string | undefined {
  const clean = text.replace(/\s+/g, " ").trim();
  if (words(clean).length <= max) return clean;
  const pieces = clean.match(/[^.!?,;:]+[.!?,;:]*/g)?.map((s) => s.trim()) ?? [];
  let out = "";
  for (const piece of pieces) {
    const next = out ? `${out} ${piece}` : piece;
    if (words(next).length > max) break;
    out = next;
  }
  if (words(out).length < 2) return undefined;
  return /[.!?]$/.test(out) ? out : `${out.replace(/[,;:]$/, "")}.`;
}

/**
 * Validate the model's tool input. Throws on anything unusable (the engine then falls back);
 * tolerates small deviations (priority as string, unknown tactic, junk ledger entries).
 */
export function parseCoachOutput(input: unknown): ParsedCoachOutput {
  const raw = typeof input === "string" ? (JSON.parse(input) as unknown) : input;
  if (!raw || typeof raw !== "object") throw new Error("coach output is not an object");
  const o = raw as Record<string, unknown>;
  if (o.action !== "whisper" && o.action !== "silent") throw new Error(`coach output has invalid action ${JSON.stringify(o.action)}`);
  // Quotes are not spoken; drop them so they do not count as words or confuse TTS.
  const text = typeof o.text === "string" ? o.text.replace(/["“”„]/g, "").replace(/\s+/g, " ").trim() : "";
  if (o.action === "whisper" && !text) throw new Error("coach output: whisper without text");
  const p = Number(o.priority);
  const priority: Priority = p === 1 || p === 3 ? p : 2;
  const ledgerUpdates: ParsedCoachOutput["ledgerUpdates"] = [];
  if (Array.isArray(o.ledgerUpdates)) {
    for (const u of o.ledgerUpdates) {
      if (!u || typeof u !== "object") continue;
      const { field, value } = u as Record<string, unknown>;
      if (typeof field !== "string" || !(LEDGER_TEXT_FIELDS as readonly string[]).includes(field)) continue;
      if (typeof value !== "string" || !value.trim() || value.length > 60) continue;
      ledgerUpdates.push({ field: field as LedgerTextField, value: value.trim() });
    }
  }
  return {
    action: o.action,
    // Length is enforced later (label budget, boundary cut, else keyword fallback).
    text: o.action === "whisper" ? text : "",
    priority,
    ...(isTacticCode(o.tactic) ? { tactic: o.tactic } : {}),
    ledgerUpdates,
  };
}

/** The model may only mark a tip urgent (priority 1) for these; anything else is capped at 2. */
const URGENT_SENSITIVE =
  /card number|credit card|debit card|\bcvv\b|password|\bpin\b|\botp\b|verification code|social security|\bssn\b|date of birth|bank account|nomor kartu|kartu kredit|kartu debit|kata sandi|kode verifikasi|kode otp|\bnik\b|\bktp\b|tanggal lahir|nomor rekening|nama ibu/i;
/** Figures (amounts, dates, percentages) the caller may get wrong or be bound to. */
const URGENT_FIGURE = /\d|percent|persen|ribu|juta|rupiah|\brp\b|dollar|\$/i;
/** The caller is committing to something ("oke deh, saya ambil", "fine, I'll take it"). */
const URGENT_COMMITMENT =
  /\b(?:saya ambil|saya terima|ambil (?:saja|deh)|oke deh|ok deh|setuju|boleh deh|i'll take|i will take|i accept|sounds good|deal|sign me up|let's do (?:it|that))\b/i;

/** Priority 1 only for checklist (deterministic), sensitive-data requests, figures or a caller commitment. */
export function capPriority(priority: Priority, latest: string, lastUser: string): Priority {
  if (priority !== 1) return priority;
  if (URGENT_SENSITIVE.test(latest) || URGENT_FIGURE.test(latest) || URGENT_COMMITMENT.test(lastUser)) return 1;
  return 2;
}

const STOPWORDS: Record<Language, ReadonlySet<string>> = {
  "en-US": new Set(
    "the a an to you your and or for is are it of now them with do not please ask say just that this be get keep no yes on in at if they their today want don't it's".split(" "),
  ),
  "id-ID": new Set(
    "yang dan untuk minta anda saja tidak ini itu dengan sekarang hari mau tolak bisa ke di dari lewat saya jangan tetap sudah belum nomor batal dulu kalau atau juga".split(" "),
  ),
};

/** Crude language check of a tip: more stopwords of the other language than of the session's one. */
export function isWrongLanguage(text: string, language: Language): boolean {
  const other: Language = language === "id-ID" ? "en-US" : "id-ID";
  const tokens = text.toLowerCase().match(/[a-z']+/g) ?? [];
  const own = tokens.filter((t) => STOPWORDS[language].has(t)).length;
  const foreign = tokens.filter((t) => STOPWORDS[other].has(t)).length;
  return foreign >= 1 && foreign > own;
}

const LANGUAGE_NAMES: Record<Language, string> = { "en-US": "English", "id-ID": "Indonesian (Bahasa Indonesia)" };

/** Cacheable system prompt: depends only on playbook + language. */
export function coachSystemPrompt(strings: PlaybookStrings, language: Language): string {
  const b = strings.coach.llm;
  return [
    "You are Second Ear, a whisper coach on a live phone call. Only the caller hears you; the other party never does.",
    `Scenario: ${strings.title}. The other party is ${strings.opponent.name} from ${strings.opponent.company}, a retention agent.`,
    b.brief,
    "",
    "Retention tactics (set `tactic` to the code when the agent's LATEST line uses one, else none):",
    ...b.tactics.map((t) => `- ${t.code}: ${t.description}`),
    "",
    "Rules:",
    "- Default to silent. Whisper only when the agent's LATEST line needs a reaction from the caller right now.",
    "- React to the WHOLE latest line and to the facts so far. If the agent already processed the cancellation or gave a confirmation number, never push for cancellation or a different channel again.",
    "- Never ask for a fact that is already in 'Facts so far'. When the goal is reached and the facts are collected, stay silent.",
    "- Do not repeat a recent whisper. Do not explain; give the caller words or one action.",
    `- Tip: imperative, at most ${MAX_TIP_WORDS} words (it is spoken while the call goes on), no quotation marks, written in ${LANGUAGE_NAMES[language]}. Do NOT include a tactic label; the system adds a 2-word one.`,
    "- The caller decides. If the caller explicitly accepted an offer ('Caller accepted' in the facts), respect it: never push cancellation again; only help pin down the offer details (price after the promo, end date, reference number).",
    "- priority 1 only when the caller is about to commit to the wrong thing (accepting an offer, a wrong amount or date) or the agent asks for sensitive data; otherwise 2.",
    "- ledgerUpdates: only facts the agent actually stated (confirmationNumber, finalBillingDate, writtenConfirmation channel, agentName, deadline; after an accepted offer: regularPrice, promoEndDate, offerReference).",
    "Always answer by calling the coach_decision tool.",
  ].join("\n");
}

const SPEAKER_LABEL: Record<CoachLine["speaker"], string> = { opponent: "Agent", user: "Caller", coach: "Coach (whisper)" };

export function coachUserPrompt(input: {
  goal: string;
  ledger: Ledger;
  labelled: readonly TacticCode[];
  lines: readonly CoachLine[];
  latest: string;
}): string {
  const recent = input.lines.slice(-COACH_CONTEXT_TURNS);
  const { offersMade, ...facts } = input.ledger;
  const goal =
    facts.outcome === "accepted-offer"
      ? `Caller accepted the ${facts.acceptedOffer ?? "retention"} offer (their decision, do not push cancellation). Now: get the offer details. Original goal was: ${input.goal}`
      : input.goal;
  return [
    `Caller's goal: ${goal}`,
    `Facts so far: ${JSON.stringify(facts)}`,
    `Tactics used so far: ${offersMade.join(", ") || "none"}. Already named to the caller: ${input.labelled.join(", ") || "none"}.`,
    "Transcript (oldest first):",
    ...recent.map((l) => `${SPEAKER_LABEL[l.speaker]}: ${l.text}`),
    "",
    `LATEST agent line: "${input.latest}"`,
  ].join("\n");
}

export interface CoachEngineOptions {
  strings: PlaybookStrings;
  language: Language;
  goal?: string;
  llm?: CoachLlm;
  timeoutMs?: number;
  log?: (message: string) => void;
  now?: () => number;
}

/**
 * M3 coach brain, one per session. Per opponent line: update the fact ledger, then
 * 1. closing signal (confirmation / goodbye / "anything else") -> deterministic checklist, priority 1;
 * 2. else ask the LLM (forced tool call, thinking off, {@link COACH_TIMEOUT_MS});
 * 3. LLM missing/error/timeout -> keyword rules of the playbook (no default nag).
 * A newly seen tactic is named once with a 2-word label: "Diskon retensi. <tip>" (<= 8 words).
 * The caller's own words are read too: an explicit acceptance of an offer switches the coach to
 * the offer checklist (no more pushing), one hesitation gets one "still cancelling?" nudge.
 */
export class CoachEngine {
  readonly ledger: Ledger = emptyLedger();
  private readonly labelled: TacticCode[] = [];
  private readonly sentAt = new Map<string, number>();
  private turn = 0;
  private checklistDoneSent = false;
  /** The one "still cancelling?" nudge after a hesitation was delivered. */
  private nudged = false;
  /** Caller lines already fed to the ledger. */
  private userSeen = 0;
  private readonly system: string;

  constructor(private readonly opts: CoachEngineOptions) {
    this.system = coachSystemPrompt(opts.strings, opts.language);
  }

  private get brief() {
    return this.opts.strings.coach.llm;
  }

  /** Record an opponent line that is not coached (e.g. the greeting): facts only. */
  observe(text: string): void {
    observeOpponentLine(this.ledger, this.brief, text);
  }

  /** Decide on the latest opponent line of `lines` (the last `opponent` entry). */
  async decide(lines: readonly CoachLine[]): Promise<CoachDecision> {
    const started = (this.opts.now ?? Date.now)();
    const elapsed = (): number => (this.opts.now ?? Date.now)() - started;
    const reversed = [...lines].reverse();
    const latest = reversed.find((l) => l.speaker === "opponent")?.text ?? "";
    const lastUser = reversed.find((l) => l.speaker === "user")?.text ?? "";
    this.turn += 1;
    // The caller's new words since the last decision: did they accept, hesitate or recommit?
    const stance = this.observeCaller(lines);
    const hadCode = Boolean(this.ledger.confirmationNumber ?? this.ledger.offerReference);
    this.observe(latest);
    if (stance) this.opts.log?.(`coach caller stance: ${stance}${this.ledger.acceptedOffer ? ` (${this.ledger.acceptedOffer})` : ""}`);

    // Closing: a goodbye/"anything else I can help with" sentence that is not negated, or a
    // confirmation/reference number given just now. Retention lines ("ada lagi yang bisa saya
    // tawarkan?", "can't be cancelled over the phone") do not count.
    const codeGiven = !hadCode && Boolean(this.ledger.confirmationNumber ?? this.ledger.offerReference);
    const closing = codeGiven || affirms(this.brief.closingSignal, latest);
    const accepted = this.ledger.outcome === "accepted-offer";

    if (accepted) {
      // The caller chose the offer: no more pushing. Closing -> offer checklist; the turn of the
      // acceptance -> one light acknowledgement; otherwise the LLM (goal rewritten), never "cancel".
      if (closing) return { ...this.offerChecklist(), latencyMs: elapsed() };
      if (stance === "accepted") return { ...this.finish(this.brief.acceptAck, 1, undefined, "checklist"), latencyMs: elapsed() };
    } else {
      if (closing) {
        const claimed = this.ledger.cancelled || affirms(this.brief.cancelledWhen, latest);
        return { ...this.checklist(claimed), latencyMs: elapsed() };
      }
      if (stance === "hesitant" && !this.nudged) return { ...this.finish(this.brief.hesitantNudge, 1, undefined, "checklist"), latencyMs: elapsed() };
    }

    if (this.opts.llm) {
      try {
        const parsed = await this.askLlm(lines, latest);
        const rejected = applyLedgerUpdates(this.ledger, parsed.ledgerUpdates, latest);
        if (rejected.length > 0) {
          this.opts.log?.(`coach ledger updates not in the agent's line, ignored: ${rejected.map((u) => u.field).join(", ")}`);
        }
        const tactic = parsed.tactic ?? (parsed.action === "whisper" ? this.detectTactic(latest) : undefined);
        if (tactic && !this.ledger.offersMade.includes(tactic)) this.ledger.offersMade.push(tactic);
        const priority = capPriority(parsed.priority, latest, lastUser);
        if (parsed.action === "silent") return { action: "silent", text: "", priority, ...(tactic ? { tactic } : {}), source: "llm", reason: "model chose silence", latencyMs: elapsed() };
        if (accepted && this.brief.cancelWords.test(parsed.text)) {
          return { ...this.silent("llm", `caller accepted an offer; dropped push: "${parsed.text}"`, tactic), latencyMs: elapsed() };
        }
        const decision = this.finish(parsed.text, priority, tactic, "llm");
        if (decision) return { ...decision, latencyMs: elapsed() };
        this.opts.log?.(`coach tip too long (> ${MAX_WHISPER_WORDS} words with label, no clean cut), keyword fallback: "${parsed.text}"`);
        return { ...this.fallback(latest, `tip too long: "${parsed.text}"`, tactic), latencyMs: elapsed() };
      } catch (err) {
        this.opts.log?.(`coach LLM failed after ${elapsed()} ms, keyword fallback: ${(err as Error).message}`);
        return { ...this.fallback(latest, `llm error: ${(err as Error).message}`), latencyMs: elapsed() };
      }
    }
    return { ...this.fallback(latest, "no LLM"), latencyMs: elapsed() };
  }

  /** Feed the caller lines not seen yet to the ledger; returns the strongest stance event. */
  private observeCaller(lines: readonly CoachLine[]): StanceEvent | undefined {
    const userLines = lines.filter((l) => l.speaker === "user");
    let event: StanceEvent | undefined;
    for (const line of userLines.slice(this.userSeen)) {
      event = observeCallerLine(this.ledger, this.brief, line.text) ?? event;
    }
    this.userSeen = userLines.length;
    return event;
  }

  /** Call once the whisper was actually delivered (tactic label + repeat bookkeeping). */
  markSent(decision: CoachDecision): void {
    if (decision.action !== "whisper") return;
    this.sentAt.set(decision.text, this.turn);
    const def = decision.tactic ? this.brief.tactics.find((t) => t.code === decision.tactic) : undefined;
    if (def && decision.text.startsWith(`${def.label}.`) && !this.labelled.includes(def.code)) this.labelled.push(def.code);
    if (decision.text === this.brief.checklistDone) this.checklistDoneSent = true;
    if (decision.text === this.brief.hesitantNudge) this.nudged = true;
  }

  private async askLlm(lines: readonly CoachLine[], latest: string): Promise<ParsedCoachOutput> {
    const llm = this.opts.llm!;
    const controller = new AbortController();
    const timeoutMs = this.opts.timeoutMs ?? COACH_TIMEOUT_MS;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`timeout after ${timeoutMs} ms`));
      }, timeoutMs);
    });
    try {
      const user = coachUserPrompt({
        goal: this.opts.goal ?? this.opts.strings.intake.defaultGoal,
        ledger: this.ledger,
        labelled: this.labelled,
        lines,
        latest,
      });
      const raw = await Promise.race([llm.decide({ system: this.system, user, language: this.opts.language, signal: controller.signal }), timeout]);
      const parsed = parseCoachOutput(raw);
      if (parsed.action === "whisper" && isWrongLanguage(parsed.text, this.opts.language)) {
        throw new Error(`coach tip not in ${this.opts.language}: "${parsed.text}"`);
      }
      return parsed;
    } finally {
      clearTimeout(timer);
    }
  }

  private detectTactic(text: string): TacticCode | undefined {
    return this.brief.tactics.find((t) => t.pattern.test(text))?.code;
  }

  private silent(source: DecisionSource, reason: string, tactic?: TacticCode): Omit<CoachDecision, "latencyMs"> {
    return { action: "silent", text: "", priority: 3, ...(tactic ? { tactic } : {}), source, reason };
  }

  /**
   * Name a new tactic with its 2-word label ("Diskon retensi."), fit the whole whisper into
   * {@link MAX_WHISPER_WORDS} at a sentence/clause boundary, drop a recent repeat.
   * Returns undefined when an LLM tip has no clean cut that fits (caller falls back); playbook
   * texts are written to fit and are hard-clamped as a last resort.
   */
  private finish(tip: string, priority: Priority, tactic: TacticCode | undefined, source: "llm"): Omit<CoachDecision, "latencyMs"> | undefined;
  private finish(tip: string, priority: Priority, tactic: TacticCode | undefined, source: Exclude<DecisionSource, "llm">): Omit<CoachDecision, "latencyMs">;
  private finish(tip: string, priority: Priority, tactic: TacticCode | undefined, source: DecisionSource): Omit<CoachDecision, "latencyMs"> | undefined {
    const def = tactic ? this.brief.tactics.find((t) => t.code === tactic) : undefined;
    const label = def && !this.labelled.includes(def.code) ? `${def.label}.` : "";
    const budget = MAX_WHISPER_WORDS - words(label).length;
    const fitted = fitWords(tip, budget) ?? (source === "llm" ? undefined : clampWords(tip, budget));
    if (!fitted) return undefined;
    const text = label ? `${label} ${fitted}` : fitted;
    const previous = this.sentAt.get(text);
    if (previous !== undefined && this.turn - previous < MIN_REPEAT_GAP_TURNS) {
      return this.silent(source, `same tip ${this.turn - previous} turn(s) ago`, tactic);
    }
    return { action: "whisper", text, priority, ...(tactic ? { tactic } : {}), source };
  }

  private checklist(cancelled: boolean): Omit<CoachDecision, "latencyMs"> {
    if (!cancelled) return this.finish(this.brief.notCancelled, 1, undefined, "checklist");
    const missing = missingChecklist(this.ledger);
    if (missing.length > 0) return this.finish(checklistWhisper(this.brief, missing), 1, undefined, "checklist");
    return this.allSet();
  }

  /** Closing after the caller accepted an offer: price after the promo, end date, reference. */
  private offerChecklist(): Omit<CoachDecision, "latencyMs"> {
    const missing = missingOfferChecklist(this.ledger);
    if (missing.length > 0) return this.finish(offerChecklistWhisper(this.brief, missing), 1, undefined, "checklist");
    return this.allSet();
  }

  private allSet(): Omit<CoachDecision, "latencyMs"> {
    if (this.checklistDoneSent) return this.silent("checklist", "checklist complete (already said)");
    return { action: "whisper", text: this.brief.checklistDone, priority: 2, source: "checklist" };
  }

  /**
   * Keyword rules of the M1 policy (or the rule of `tactic`). Never nags with the default tip;
   * quiet once cancelled or once the caller accepted an offer (the rules push cancellation).
   */
  private fallback(latest: string, reason: string, tactic?: TacticCode): Omit<CoachDecision, "latencyMs"> {
    if (this.ledger.cancelled) return this.silent("fallback", `${reason}; already cancelled`);
    if (this.ledger.outcome === "accepted-offer") return this.silent("fallback", `${reason}; caller accepted an offer`);
    const rules = this.opts.strings.coach.rules;
    const byTactic = tactic ? rules.find((r) => r.tactic === tactic) : undefined;
    const tip = byTactic?.whisper ?? pickWhisper(this.opts.strings, latest);
    if (tip === this.opts.strings.coach.defaultWhisper) return this.silent("fallback", `${reason}; no keyword matched`);
    const rule = byTactic ?? rules.find((r) => r.whisper === tip);
    return { ...this.finish(tip, 2, rule?.tactic, "fallback"), reason };
  }
}
