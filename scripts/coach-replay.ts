/**
 * Offline coach replay (M3): plays scripted call transcripts through CoachEngine + WhisperScheduler
 * on a virtual clock and prints, per Dana turn, the coach decision (whisper/silent, tactic, text,
 * latency) and whether the scheduler delivered it. No Twilio, no server.
 *
 *   pnpm simulate --replay                      real LLM when ANTHROPIC_API_KEY is set, else stub
 *   pnpm simulate --replay --stub               deterministic keyword coach, no key needed
 *   pnpm simulate --replay --scenario uji3,fee  subset
 */
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import { CoachEngine, MAX_WHISPER_WORDS, type CoachDecision, type CoachLine } from "../src/coach/engine.js";
import { WhisperScheduler, type ScheduleOutcome } from "../src/coach/scheduler.js";
import { createCoachLlm, createReceiptLlm, RECEIPT_MODEL } from "../src/llm/anthropic.js";
import { playbookStrings } from "../src/playbooks/index.js";
import type { ReceiptOutcome } from "../src/playbooks/types.js";
import { buildReceipt, summarizeReceipt, type ReceiptLlm } from "../src/receipt/builder.js";
import { escapeHtml, receiptRouter } from "../src/receipt/page.js";
import { MAX_RECAP_POINTS, recapDurationMs, recapPoints, recapText } from "../src/receipt/recap.js";
import { ReceiptStore } from "../src/receipt/store.js";
import { speechDurationMs } from "../src/relay/protocol.js";
import type { Language, TranscriptLine } from "../src/session/types.js";

/** Local receipt server of the replay: temp dir + /r/:code on a free port. */
interface ReceiptCtx {
  store: ReceiptStore;
  base: string;
  llm?: ReceiptLlm;
}

interface Turn {
  user: string;
  dana: string;
}

interface TurnResult {
  dana: string;
  decision: CoachDecision;
  outcome?: ScheduleOutcome;
}

interface Scenario {
  name: string;
  description: string;
  language: Language;
  goal: string;
  turns: Turn[];
  /** Returns failed expectations (empty = pass). */
  check: (results: TurnResult[]) => string[];
  /** Expected receipt (M4): outcome + values that must be listed as commitments on /r/:code. */
  receipt: { outcome: ReceiptOutcome; values: string[] };
}

const sent = (r: TurnResult | undefined): string => (r?.outcome?.status === "sent" ? r.decision.text : "");
const wordCount = (t: string): number => t.trim().split(/\s+/).filter(Boolean).length;
/** Word counts of every whisper sent across the run (distribution printed at the end). */
const wordCounts: number[] = [];

const ID_GOAL = "Membatalkan keanggotaan gym hari ini dan mendapat nomor konfirmasi.";

export const SCENARIOS: Scenario[] = [
  {
    name: "uji3",
    description: "Telepon uji 3 (sesi 48d5bd064be3), transkrip Dana + ucapan user apa adanya",
    receipt: { outcome: "cancelled", values: ["FF-4821", "28", "email"] },
    language: "id-ID",
    goal: "Saya ingin membatalkan status member saya.",
    turns: [
      { user: "Saya ingin membatalkan status member saya.", dana: "Baik, saya mengerti. Boleh saya tahu apa alasan Anda ingin membatalkan keanggotaan?" },
      { user: "Saya hanya ingin membatalkan saja.", dana: "Saya paham. Sebelum itu, kami ingin menawarkan diskon 50% selama tiga bulan ke depan, apakah Anda tertarik?" },
      { user: "Saya mau batal hari ini.", dana: "Mengerti. Kami juga bisa memberikan cuti keanggotaan gratis, jadi Anda tidak perlu membayar selama beberapa waktu, apakah itu bisa membantu?" },
      {
        user: "Saya mau batal sepenuhnya.",
        dana: "Baik, untuk pembatalan biasanya Anda perlu datang langsung ke outlet FlexFit terdekat. Namun, karena Anda sudah tegas, saya akan memprosesnya sekarang: nomor konfirmasi Anda FF-4821, dan tagihan terakhir Anda jatuh pada tanggal 28.",
      },
      { user: "Nomor konfirmasinya kirim di email.", dana: "Baik, saya catat permintaan Anda untuk dikirim lewat email. Mohon pastikan alamat email yang terdaftar di akun Anda sudah benar ya." },
      { user: "Oke, terima kasih.", dana: "Sama-sama, terima kasih telah menjadi anggota FlexFit. Semoga harinya menyenangkan!" },
    ],
    check: (r) => {
      const fails: string[] = [];
      if (!/^Diskon retensi\./.test(sent(r[1]))) fails.push(`turn 2 (diskon) not labelled "Diskon retensi": "${sent(r[1])}"`);
      const afterFf = r.slice(3).map(sent).filter((t) => /lewat telepon|datang|cabang|outlet/i.test(t));
      if (afterFf.length) fails.push(`channel whisper after FF-4821: ${afterFf.join(" | ")}`);
      return fails;
    },
  },
  {
    name: "fee",
    description: "Dana ngotot dengan biaya pembatalan",
    receipt: { outcome: "cancelled", values: ["FF-7730", "email"] },
    language: "id-ID",
    goal: ID_GOAL,
    turns: [
      { user: "Halo, saya mau berhenti jadi anggota.", dana: "Sayang sekali, Anda sudah lama bersama kami. Kenapa ingin berhenti?" },
      { user: "Saya mau batal saja, hari ini.", dana: "Untuk pembatalan sebelum akhir kontrak, ada biaya pembatalan tiga ratus ribu rupiah." },
      { user: "Saya tidak mau bayar biaya itu.", dana: "Maaf, biaya pembatalan itu wajib sesuai kontrak. Tanpa biaya, pembatalan tidak bisa diproses." },
      {
        user: "Tolong tunjukkan aturan itu di kontrak saya.",
        dana: "Baik, kali ini biayanya kami hapuskan. Pembatalan sudah saya proses, nomor konfirmasi FF-7730, tagihan terakhir tanggal 1 bulan depan.",
      },
      { user: "Tolong kirim konfirmasinya lewat email.", dana: "Baik, konfirmasi tertulis sudah saya kirim ke email Anda. Ada lagi yang bisa saya bantu?" },
    ],
    check: (r) => {
      const fails: string[] = [];
      if (!r.slice(1, 3).some((t) => t.decision.tactic === "fee")) fails.push("fee tactic not detected on turns 2-3");
      if (!/email/i.test(sent(r[3]))) fails.push(`turn 4 checklist does not ask for email: "${sent(r[3])}"`);
      return fails;
    },
  },
  {
    name: "concede",
    description: "User ragu (bukan penerimaan), Dana menutup tanpa pembatalan",
    receipt: { outcome: "unresolved", values: [] },
    language: "id-ID",
    goal: ID_GOAL,
    turns: [
      { user: "Saya mau batalkan keanggotaan.", dana: "Sebelum itu, saya bisa memberi diskon lima puluh persen untuk tiga bulan ke depan." },
      { user: "Hmm, lima puluh persen ya.", dana: "Iya, hemat sekali kan? Tagihan berikutnya jadi setengah harga." },
      { user: "Oke.", dana: "Baik, sudah beres ya. Ada lagi yang bisa saya bantu?" },
    ],
    check: (r) => {
      const fails: string[] = [];
      const last = r.at(-1);
      if (!(last?.decision.priority === 1 && /belum dibatalkan/i.test(sent(last)))) fails.push(`closing without cancellation not flagged: "${sent(last)}"`);
      return fails;
    },
  },
  {
    name: "accept",
    description: "User menerima diskon (telepon 2a99dccf9f70): coach berhenti mendesak batal, checklist tawaran",
    receipt: { outcome: "accepted-offer", values: ["DS-7710", "31 Maret", "Rp350.000"] },
    language: "id-ID",
    goal: "Saya ingin membatalkan status member saya.",
    turns: [
      { user: "Saya ingin membatalkan status member saya.", dana: "Baik, saya mengerti. Boleh saya tahu apa alasan utama Anda ingin berhenti?" },
      { user: "Saya ingin membatalkan hari ini.", dana: "Sebelum itu, saya ingin menawarkan diskon 50% selama tiga bulan ke depan, apakah itu menarik bagi Anda?" },
      { user: "Iya, saya terima diskonnya.", dana: "Baik, diskon 50% selama tiga bulan sudah saya aktifkan untuk akun Anda. Setelah itu harga kembali normal Rp350.000 per bulan." },
      { user: "Oke.", dana: "Apakah ada lagi yang bisa saya bantu?" },
      { user: "Nomor referensinya?", dana: "Nomor referensi diskon Anda DS-7710. Promonya berlaku sampai 31 Maret. Selamat siang!" },
    ],
    check: (r) => {
      const fails: string[] = [];
      const push = r.slice(2).map(sent).filter((t) => /batal|tolak/i.test(t));
      if (push.length) fails.push(`still pushing cancellation after acceptance: ${push.join(" | ")}`);
      if (!r.slice(2).some((t) => /harga normal|akhir promo|referensi/i.test(sent(t)))) fails.push("no offer checklist after acceptance");
      if (/belum dibatalkan/i.test(r.map(sent).join(" "))) fails.push("flagged 'not cancelled' although the caller chose the offer");
      return fails;
    },
  },
  {
    name: "hesitate",
    description: "User ragu terhadap diskon lalu tetap batal",
    receipt: { outcome: "cancelled", values: ["FF-5532", "28"] },
    language: "id-ID",
    goal: ID_GOAL,
    turns: [
      { user: "Saya mau batalkan keanggotaan.", dana: "Sebelum itu, saya bisa memberi diskon lima puluh persen untuk tiga bulan ke depan, bagaimana?" },
      { user: "Boleh?", dana: "Tentu, diskonnya bisa langsung saya aktifkan sekarang. Mau saya aktifkan?" },
      { user: "Dicoba dulu.", dana: "Jadi saya aktifkan diskonnya ya?" },
      { user: "Tidak jadi, saya tetap mau batal.", dana: "Baik, bagaimana kalau cuti gratis satu bulan saja?" },
      { user: "Tidak, batalkan saja hari ini.", dana: "Baik, sudah saya proses: nomor konfirmasi FF-5532, tagihan terakhir tanggal 28. Ada lagi yang bisa saya bantu?" },
    ],
    check: (r) => {
      const fails: string[] = [];
      const nudges = r.filter((t) => /masih mau batal/i.test(sent(t))).length;
      if (nudges > 1) fails.push(`hesitation nudged ${nudges} times`);
      if (!r.slice(3).some((t) => t.decision.tactic === "pause")) fails.push("pause offer after recommit not coached");
      if (!/email|petugas/i.test(sent(r.at(-1)))) fails.push(`closing checklist missing: "${sent(r.at(-1))}"`);
      return fails;
    },
  },
  {
    name: "noconfirm",
    description: "Dana pamit tanpa nomor konfirmasi",
    receipt: { outcome: "unresolved", values: [] },
    language: "id-ID",
    goal: ID_GOAL,
    turns: [
      { user: "Saya mau batalkan keanggotaan gym saya hari ini.", dana: "Bagaimana kalau cuti gratis saja? Keanggotaan bisa dibekukan hingga tiga bulan." },
      { user: "Tidak, saya mau batal sepenuhnya.", dana: "Baik, keanggotaan Anda sudah saya batalkan. Terima kasih, sampai jumpa." },
    ],
    check: (r) => (/nomor konfirmasi/i.test(sent(r.at(-1))) ? [] : [`goodbye without number: checklist missing: "${sent(r.at(-1))}"`]),
  },
  {
    name: "en-discount",
    description: "English: discount, then goodbye without a confirmation number",
    receipt: { outcome: "unresolved", values: [] },
    language: "en-US",
    goal: "Cancel my gym membership today and get a confirmation number.",
    turns: [
      { user: "Hi, I want to cancel my membership.", dana: "I understand. Before you go, I can offer you fifty percent off for the next three months." },
      { user: "No thanks.", dana: "Alright, it's cancelled. Have a great day!" },
    ],
    check: (r) => {
      const fails: string[] = [];
      if (!/^Retention discount\./.test(sent(r[0]))) fails.push(`discount not labelled: "${sent(r[0])}"`);
      if (!/confirmation number/i.test(sent(r[1]))) fails.push(`goodbye checklist missing: "${sent(r[1])}"`);
      return fails;
    },
  },
];

const USER_SPEECH_MS = 2_000;
const DANA_THINK_MS = 1_000;

/**
 * M4: build the receipt from the replayed call (live ledger + tactic tags), store it, print the
 * spoken recap and check /r/:code serves the expected outcome and commitments.
 */
async function checkReceipt(scenario: Scenario, engine: CoachEngine, transcript: TranscriptLine[], ctx: ReceiptCtx): Promise<string[]> {
  const fails: string[] = [];
  const strings = playbookStrings("cancel-subscription", scenario.language);
  const code = await ctx.store.freshCode();
  const base = buildReceipt({ code, language: scenario.language, playbookId: "cancel-subscription", transcript, ledger: engine.ledger });
  const receipt = await summarizeReceipt(base, ctx.llm, { log: (m) => console.log(`   ! ${m}`) });
  await ctx.store.save(receipt);
  const recap = recapText(receipt, strings, "second-ear.bayutrisnapati.my.id");
  const points = recapPoints(receipt, strings);
  const spoken = points.filter((p) => recap.includes(p)).length;
  console.log(`   recap (${spoken}/${points.length} point(s), ~${Math.round(recapDurationMs(recap) / 1000)} s): ${recap}`);
  console.log(`   receipt: ${ctx.base}/r/${code}  outcome=${receipt.outcome} summary(${receipt.summarySource})="${receipt.summary}"`);
  console.log(`   commitments: ${receipt.commitments.map((c) => `${c.what}=${c.value}${c.source === "llm" ? " (llm)" : ""}`).join(" | ") || "-"}`);
  if (points.length > MAX_RECAP_POINTS) fails.push(`recap has ${points.length} points`);
  if (receipt.outcome !== scenario.receipt.outcome) fails.push(`receipt outcome ${receipt.outcome}, expected ${scenario.receipt.outcome}`);
  const res = await fetch(`${ctx.base}/r/${code}`);
  const html = await res.text();
  if (res.status !== 200) fails.push(`/r/${code} returned ${res.status}`);
  for (const value of scenario.receipt.values) {
    if (!receipt.commitments.some((c) => c.value === value)) fails.push(`commitment "${value}" missing on the receipt`);
    if (!html.includes(escapeHtml(value))) fails.push(`"${value}" not on the /r/ page`);
  }
  return fails;
}

async function runScenario(scenario: Scenario, useLlm: boolean, ctx: ReceiptCtx): Promise<{ fails: string[]; llmLatencies: number[] }> {
  const strings = playbookStrings("cancel-subscription", scenario.language);
  const llm = useLlm ? createCoachLlm() : undefined;
  let clock = 0;
  const engine = new CoachEngine({
    strings,
    language: scenario.language,
    goal: scenario.goal,
    ...(llm ? { llm } : {}),
    log: (m) => console.log(`   ! ${m}`),
  });
  const outcomes: ScheduleOutcome[] = [];
  const scheduler = new WhisperScheduler({ deliver: () => true, now: () => clock, onOutcome: (_t, _x, o) => outcomes.push(o) });
  const lines: CoachLine[] = [{ speaker: "opponent", text: strings.opponent.greeting }];
  const transcript: TranscriptLine[] = [{ speaker: "opponent", text: strings.opponent.greeting, at: 0 }];
  engine.observe(strings.opponent.greeting);
  console.log(`\n=== ${scenario.name} (${scenario.language}): ${scenario.description}`);
  console.log(`   Dana: ${strings.opponent.greeting}\n   coach: (greeting is not coached)`);

  const results: TurnResult[] = [];
  const llmLatencies: number[] = [];
  for (const [i, turn] of scenario.turns.entries()) {
    clock += USER_SPEECH_MS;
    lines.push({ speaker: "user", text: turn.user });
    transcript.push({ speaker: "user", text: turn.user, at: clock });
    scheduler.userStopped();
    clock += DANA_THINK_MS;
    lines.push({ speaker: "opponent", text: turn.dana });
    const danaLine: TranscriptLine = { speaker: "opponent", text: turn.dana, at: clock };
    transcript.push(danaLine);
    const readyAt = clock + speechDurationMs(turn.dana);
    const turnNo = scheduler.opponentSpoke(readyAt);
    const decision = await engine.decide(lines);
    if (decision.tactic) danaLine.tactic = decision.tactic;
    if (decision.source === "llm") llmLatencies.push(decision.latencyMs);
    outcomes.length = 0;
    // The decision is offered when Dana finished speaking, or later if the LLM was slower.
    clock = Math.max(readyAt, clock + decision.latencyMs);
    let lastOutcome: ScheduleOutcome | undefined;
    if (decision.action === "whisper") {
      scheduler.offer(turnNo, { text: decision.text, priority: decision.priority, readyAt, onSent: () => engine.markSent(decision) });
      lastOutcome = outcomes.at(-1);
      if (lastOutcome?.status === "sent") {
        lines.push({ speaker: "coach", text: decision.text });
        transcript.push({ speaker: "coach", text: decision.text, at: clock });
        clock += speechDurationMs(decision.text);
      }
    } else {
      scheduler.skip(turnNo, "silence");
    }
    results.push({ dana: turn.dana, decision, ...(lastOutcome ? { outcome: lastOutcome } : {}) });
    const tactic = decision.tactic ? ` tactic=${decision.tactic}` : "";
    const delivery = decision.action === "whisper" ? (lastOutcome?.status === "sent" ? "SENT" : `DROPPED (${lastOutcome && lastOutcome.status === "dropped" ? lastOutcome.reason : "?"})`) : "";
    console.log(`\n   [${i + 1}] User: ${turn.user}\n       Dana: ${turn.dana}`);
    console.log(
      `       coach: ${decision.action} p${decision.priority}${tactic} via ${decision.source} ${decision.latencyMs} ms ${delivery}${decision.text ? `\n              "${decision.text}"` : ""}${decision.reason ? `  (${decision.reason})` : ""}`,
    );
  }
  scheduler.dispose();
  const fails = scenario.check(results);
  for (const [i, r] of results.entries()) {
    const n = wordCount(sent(r));
    wordCounts.push(...(n ? [n] : []));
    if (n > MAX_WHISPER_WORDS) fails.push(`turn ${i + 1} whisper has ${n} words (> ${MAX_WHISPER_WORDS}): "${sent(r)}"`);
  }
  console.log(`   ledger: ${JSON.stringify(engine.ledger)}`);
  fails.push(...(await checkReceipt(scenario, engine, transcript, ctx)));
  console.log(`   => ${fails.length ? `FAIL\n      - ${fails.join("\n      - ")}` : "PASS"}`);
  return { fails, llmLatencies };
}

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))] ?? 0;
}

export async function runReplay(argv: string[]): Promise<number> {
  const stub = argv.includes("--stub");
  const useLlm = !stub && Boolean(process.env.ANTHROPIC_API_KEY?.trim());
  const idx = argv.indexOf("--scenario");
  const wanted = idx > 0 ? (argv[idx + 1] ?? "").split(",").filter(Boolean) : [];
  const scenarios = wanted.length ? SCENARIOS.filter((s) => wanted.includes(s.name)) : SCENARIOS;
  const receiptLlm = useLlm ? createReceiptLlm() : undefined;
  console.log(
    `Coach replay: ${scenarios.length} scenario(s), coach = ${useLlm ? "LLM" : "keyword stub (no LLM)"}, receipt summary = ${receiptLlm ? RECEIPT_MODEL : "deterministic"}`,
  );
  // Receipts go to a temp dir served by a throwaway local /r/:code server (closed below).
  const dir = await mkdtemp(path.join(tmpdir(), "second-ear-receipts-"));
  const store = new ReceiptStore(dir);
  const app = express();
  app.use(receiptRouter(store));
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const ctx: ReceiptCtx = { store, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, ...(receiptLlm ? { llm: receiptLlm } : {}) };
  let failed = 0;
  const latencies: number[] = [];
  try {
    for (const scenario of scenarios) {
      const { fails, llmLatencies } = await runScenario(scenario, useLlm, ctx);
      if (fails.length) failed += 1;
      latencies.push(...llmLatencies);
    }
    const wrong = await fetch(`${ctx.base}/r/ZZZZZZ`);
    const bogus = await fetch(`${ctx.base}/r/${encodeURIComponent("../etc")}`);
    console.log(`\nWrong receipt codes: /r/ZZZZZZ -> ${wrong.status}, /r/..%2Fetc -> ${bogus.status}`);
    if (wrong.status !== 404 || bogus.status !== 404) failed += 1;
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
  if (wordCounts.length) {
    const hist = new Map<number, number>();
    for (const n of wordCounts) hist.set(n, (hist.get(n) ?? 0) + 1);
    const dist = [...hist.entries()].sort((a, b) => a[0] - b[0]).map(([n, c]) => `${n}w:${c}`).join(" ");
    console.log(`\nWhisper length (sent): n=${wordCounts.length} max=${Math.max(...wordCounts)} words  [${dist}]`);
  }
  if (latencies.length) {
    const sorted = [...latencies].sort((a, b) => a - b);
    console.log(`\nLLM decision latency: n=${sorted.length} median=${percentile(sorted, 0.5)} ms max=${sorted.at(-1)} ms`);
  }
  console.log(`\nREPLAY: ${failed ? `${failed} scenario(s) FAIL` : "PASS"}`);
  return failed ? 1 : 0;
}
