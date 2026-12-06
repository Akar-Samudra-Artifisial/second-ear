import { describe, expect, it, vi } from "vitest";
import { capPriority, clampWords, CoachEngine, fitWords, isWrongLanguage, parseCoachOutput, type CoachLine, type CoachLlm } from "../src/coach/engine.js";
import {
  affirms,
  applyLedgerUpdates,
  emptyLedger,
  extractConfirmationNumber,
  extractWrittenConfirmation,
  observeOpponentLine,
} from "../src/coach/ledger.js";
import { playbookStrings } from "../src/playbooks/index.js";

const id = playbookStrings("cancel-subscription", "id-ID");
const en = playbookStrings("cancel-subscription", "en-US");

const FF_LINE =
  "Baik, untuk pembatalan biasanya Anda perlu datang langsung ke outlet FlexFit terdekat. Namun, karena Anda sudah tegas, saya akan memprosesnya sekarang: nomor konfirmasi Anda FF-4821, dan tagihan terakhir Anda jatuh pada tanggal 28.";

function stubLlm(output: unknown): CoachLlm & { calls: number } {
  const llm = {
    calls: 0,
    async decide() {
      llm.calls += 1;
      return output;
    },
  };
  return llm;
}

function engineWith(llm?: CoachLlm, strings = id): CoachEngine {
  const engine = new CoachEngine({ strings, language: strings === id ? "id-ID" : "en-US", ...(llm ? { llm } : {}), timeoutMs: 50 });
  engine.observe(strings.opponent.greeting);
  return engine;
}

const said = (...dana: string[]): CoachLine[] => dana.map((text) => ({ speaker: "opponent" as const, text }));

describe("parseCoachOutput", () => {
  it("accepts a valid tool input and drops junk ledger entries / unknown tactics", () => {
    const out = parseCoachOutput({
      action: "whisper",
      text: "Tolak diskonnya.",
      priority: "1",
      tactic: "bribe",
      ledgerUpdates: [{ field: "agentName", value: "Dana" }, { field: "password", value: "x" }, { field: "deadline", value: 3 }, "junk"],
    });
    expect(out).toEqual({ action: "whisper", text: "Tolak diskonnya.", priority: 1, ledgerUpdates: [{ field: "agentName", value: "Dana" }] });
  });

  it("parses a JSON string, defaults a bad priority to 2 and empties the text when silent", () => {
    expect(parseCoachOutput('{"action":"silent","text":"ignored","priority":9,"tactic":"none"}')).toEqual({
      action: "silent",
      text: "",
      priority: 2,
      ledgerUpdates: [],
    });
  });

  it("rejects unusable output", () => {
    expect(() => parseCoachOutput(null)).toThrow(/not an object/);
    expect(() => parseCoachOutput({ action: "shout", text: "x" })).toThrow(/invalid action/);
    expect(() => parseCoachOutput({ action: "whisper", text: "  " })).toThrow(/without text/);
    expect(() => parseCoachOutput("{not json")).toThrow();
  });

  it("strips quotes (length is enforced later by the engine)", () => {
    const out = parseCoachOutput({ action: "whisper", text: 'Katakan: "Saya mau batal." Lalu minta nomor konfirmasi.', priority: 2 });
    expect(out.text).toBe("Katakan: Saya mau batal. Lalu minta nomor konfirmasi.");
  });
});

describe("fitWords (no cut inside a phrase)", () => {
  it("keeps whole sentences / clauses that fit, else undefined", () => {
    expect(fitWords("Tidak, terima kasih. Tolong proses pembatalan hari ini juga.", 6)).toBe("Tidak, terima kasih.");
    expect(fitWords("Tolak cuti dengan sopan, minta langsung pembatalan dan nomor konfirmasi", 6)).toBe("Tolak cuti dengan sopan.");
    expect(fitWords("Jangan ambil diskon. Tegaskan: batalkan sekarang, minta nomor konfirmasi.", 6)).toBe("Jangan ambil diskon. Tegaskan: batalkan sekarang.");
    expect(fitWords("Minta langsung proses pembatalan hari ini juga ya", 6)).toBeUndefined();
    expect(fitWords("Pendek saja.", 6)).toBe("Pendek saja.");
  });
});

describe("clampWords", () => {
  it("cuts a long single sentence at a clause boundary, else hard", () => {
    expect(clampWords("Tolak cuti dengan sopan, minta langsung pembatalan dan nomor konfirmasi hari ini juga ya", 12)).toBe("Tolak cuti dengan sopan.");
    expect(clampWords("satu dua tiga empat lima enam", 4)).toBe("satu dua tiga empat.");
    expect(clampWords("Pendek saja.", 12)).toBe("Pendek saja.");
  });
});

describe("ledger extraction", () => {
  it("reads the confirmation number (plain or spelled), billing date and agent name", () => {
    expect(extractConfirmationNumber("Nomor konfirmasi Anda F F 4 8 2 1, tagihan terakhir tanggal 28.")).toBe("FF-4821");
    expect(extractConfirmationNumber("Biayanya Rp250.000.")).toBeUndefined();
    const ledger = observeOpponentLine(emptyLedger(), id.coach.llm, id.opponent.greeting);
    observeOpponentLine(ledger, id.coach.llm, FF_LINE);
    expect(ledger).toMatchObject({ agentName: "Dana", confirmationNumber: "FF-4821", finalBillingDate: "28", cancelled: true });
    expect(ledger.writtenConfirmation).toBeUndefined();
  });
});

describe("CoachEngine: LLM decisions and tactic labels", () => {
  it("labels a new tactic once: 'Diskon retensi.' then the plain tip", async () => {
    const llm = stubLlm({ action: "whisper", text: "Tolak, minta batal hari ini.", priority: 2, tactic: "discount", ledgerUpdates: [] });
    const engine = engineWith(llm);
    const first = await engine.decide(said("Saya bisa memberi diskon lima puluh persen."));
    expect(first).toMatchObject({ action: "whisper", source: "llm", tactic: "discount", text: "Diskon retensi. Tolak, minta batal hari ini." });
    engine.markSent(first);
    await engine.decide(said("Ada promo lain?"));
    await engine.decide(said("Bagaimana?"));
    const later = await engine.decide(said("Diskon tujuh puluh persen?"));
    expect(later.text).toBe("Tolak, minta batal hari ini.");
  });

  it("labels with the playbook pattern when the model whispers without a tactic (English)", async () => {
    const engine = engineWith(stubLlm({ action: "whisper", text: "Decline politely.", priority: 2, tactic: "none", ledgerUpdates: [] }), en);
    const d = await engine.decide(said("I can offer you fifty percent off for three months."));
    expect(d.text).toBe("Retention discount. Decline politely.");
  });

  it("keeps the model's silence and applies its ledger updates", async () => {
    const engine = engineWith(stubLlm({ action: "silent", text: "", priority: 3, tactic: "none", ledgerUpdates: [{ field: "deadline", value: "akhir bulan" }] }));
    const d = await engine.decide(said("Baik, saya cek dulu. Paling lambat akhir  Bulan ya."));
    expect(d).toMatchObject({ action: "silent", source: "llm" });
    expect(engine.ledger.deadline).toBe("akhir bulan");
  });

  it("ignores ledger updates whose value is not in the agent's latest line, and never sets cancelled", async () => {
    const log = vi.fn();
    const llm = stubLlm({
      action: "silent",
      text: "",
      priority: 3,
      tactic: "none",
      ledgerUpdates: [
        { field: "confirmationNumber", value: "FF-9999" },
        { field: "agentName", value: "Budi" },
        { field: "cancelled", value: "true" },
      ],
    });
    const engine = new CoachEngine({ strings: id, language: "id-ID", llm, timeoutMs: 50, log });
    await engine.decide(said("Baik, saya cek dulu sistemnya."));
    expect(engine.ledger).toMatchObject({ cancelled: false });
    expect(engine.ledger.confirmationNumber).toBeUndefined();
    expect(engine.ledger.agentName).toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/not in the agent's line.*confirmationNumber, agentName/));
  });

  it("an LLM-verified number (spelled out) is stored but does not mark the call cancelled", () => {
    const ledger = emptyLedger();
    const rejected = applyLedgerUpdates(ledger, [{ field: "confirmationNumber", value: "FF-4821" }], "Kode promonya F F 4 8 2 1.");
    expect(rejected).toEqual([]);
    expect(ledger).toMatchObject({ confirmationNumber: "FF-4821", cancelled: false });
  });

  it("caps the model's priority 1 unless figures, sensitive data or a caller commitment are involved", async () => {
    const p1 = { action: "whisper", text: "Tolak cutinya.", priority: 1, tactic: "none", ledgerUpdates: [] };
    expect((await engineWith(stubLlm(p1)).decide(said("Bagaimana kalau cuti gratis saja?"))).priority).toBe(2);
    expect((await engineWith(stubLlm(p1)).decide(said("Boleh sebutkan nomor kartu kredit Anda?"))).priority).toBe(1);
    expect((await engineWith(stubLlm(p1)).decide(said("Ada biaya tiga ratus ribu rupiah."))).priority).toBe(1);
    const lines: CoachLine[] = [
      { speaker: "user", text: "Oke deh, saya ambil diskonnya." },
      { speaker: "opponent", text: "Pilihan bagus, saya aktifkan sekarang." },
    ];
    expect((await engineWith(stubLlm(p1)).decide(lines)).priority).toBe(1);
    expect(capPriority(2, "nomor kartu", "")).toBe(2);
  });

  it("falls back when the tip is in the wrong language", async () => {
    const llm = stubLlm({ action: "whisper", text: "Decline the pause and ask to cancel now.", priority: 2, tactic: "pause", ledgerUpdates: [] });
    const d = await engineWith(llm).decide(said("Bagaimana kalau cuti gratis saja?"));
    expect(d).toMatchObject({ source: "fallback", text: "Tawaran cuti. Tolak cutinya. Minta batal penuh." });
    expect(d.reason).toMatch(/not in id-ID/);
    expect(isWrongLanguage("Tolak, minta batal hari ini.", "id-ID")).toBe(false);
    expect(isWrongLanguage("Tolak saja, minta batal sekarang.", "en-US")).toBe(true);
    expect(isWrongLanguage("Decline politely.", "en-US")).toBe(false);
  });
});

describe("negated / retention lines are not closing or cancellation (review fix)", () => {
  const RETENTION = [
    "Sorry, it can't be canceled over the phone. The confirmation number is only given in person, like FF-1234.",
    "Pembatalan belum bisa diproses lewat telepon, nomor konfirmasi FF-1234 hanya bisa di cabang.",
    "Ada lagi yang bisa saya tawarkan? Bagaimana dengan diskon tiga puluh persen?",
    "Is there anything else I can offer you? Maybe a free month?",
    "Keanggotaan Anda tidak dibatalkan, tapi saya bisa bekukan.",
  ];

  it.each(RETENTION)("ledger stays not cancelled: %s", (line) => {
    const ledger = observeOpponentLine(emptyLedger(), (/[a-z]+ (it|you)\b/i.test(line) ? en : id).coach.llm, line);
    expect(ledger.cancelled).toBe(false);
    expect(ledger.confirmationNumber).toBeUndefined();
  });

  it.each(RETENTION)("no checklist whisper mid-call, the LLM decides: %s", async (line) => {
    const strings = /[a-z]+ (it|you)\b/i.test(line) ? en : id;
    const llm = stubLlm({ action: "silent", text: "", priority: 2, tactic: "none", ledgerUpdates: [] });
    const d = await engineWith(llm, strings).decide(said(line));
    expect(d.source).toBe("llm");
    expect(llm.calls).toBe(1);
  });

  it("affirms() ignores 'tidak masalah' / 'no problem' as negations", () => {
    expect(affirms(id.coach.llm.cancelledWhen, "Tidak masalah, sudah saya batalkan.")).toBe(true);
    expect(affirms(en.coach.llm.closingSignal, "No problem, it's cancelled.")).toBe(true);
    expect(affirms(id.coach.llm.cancelledWhen, "Belum, sudah saya proses besok.")).toBe(false);
  });
});

describe("written confirmation only from an affirmative promise to send (review fix)", () => {
  it.each([
    "Konfirmasi tidak bisa kami kirim lewat email, Anda harus datang ke cabang.",
    "Kalau Anda datang ke cabang, kami kirim konfirmasi ke email.",
    "Anda harus kirim email ke cabang untuk membatalkan.",
    "Please send an email to your home club to cancel.",
    "We can't send confirmations by email.",
  ])("not a promise: %s", (line) => {
    expect(extractWrittenConfirmation(line)).toBeUndefined();
  });

  it.each([
    ["Konfirmasi tertulis sudah saya kirim ke email Anda.", "email"],
    ["Baik, saya catat permintaan Anda untuk dikirim lewat email.", "email"],
    ["I'll email you the confirmation right away.", "email"],
    ["You'll receive an e-mail confirmation shortly.", "email"],
  ])("promise: %s", (line, channel) => {
    expect(extractWrittenConfirmation(line)).toBe(channel);
  });
});

describe("CoachEngine: fallback", () => {
  it("falls back to the keyword rules when the LLM throws", async () => {
    const llm: CoachLlm = { decide: vi.fn().mockRejectedValue(new Error("529 overloaded")) };
    const d = await engineWith(llm).decide(said("Bagaimana kalau cuti gratis saja?"));
    expect(d).toMatchObject({ action: "whisper", source: "fallback", tactic: "pause" });
    expect(d.text).toBe("Tawaran cuti. Tolak cutinya. Minta batal penuh.");
    expect(d.reason).toMatch(/529 overloaded/);
  });

  it("falls back on timeout and on invalid output", async () => {
    const slow: CoachLlm = { decide: () => new Promise(() => {}) };
    const timedOut = await engineWith(slow).decide(said("Ada diskon lima puluh persen."));
    expect(timedOut).toMatchObject({ source: "fallback", tactic: "discount" });
    expect(timedOut.reason).toMatch(/timeout after 50 ms/);
    const junk = await engineWith(stubLlm({ action: "maybe" })).decide(said("Ada diskon lima puluh persen."));
    expect(junk).toMatchObject({ source: "fallback", action: "whisper" });
  });

  it("never nags with the default tip and stays quiet once the cancellation is done (call 3)", async () => {
    const engine = engineWith();
    expect(await engine.decide(said("Hmm, baik."))).toMatchObject({ action: "silent", source: "fallback" });
    engine.observe(FF_LINE);
    const d = await engine.decide(said("Biasanya pembatalan harus datang langsung ke klub."));
    expect(d).toMatchObject({ action: "silent" });
    expect(d.text).not.toMatch(/lewat telepon/);
  });
});

describe("CoachEngine: closing checklist", () => {
  it("call 3: FF-4821 with 'datang langsung ke outlet' -> checklist (email), not 'cancel by phone', no LLM call", async () => {
    const llm = stubLlm({ action: "whisper", text: "Minta dibatalkan lewat telepon.", priority: 2, tactic: "channel-block", ledgerUpdates: [] });
    const d = await engineWith(llm).decide(said(FF_LINE));
    expect(d).toMatchObject({ action: "whisper", source: "checklist", priority: 1, text: "Sebelum tutup, minta konfirmasi email." });
    expect(llm.calls).toBe(0);
  });

  it("goodbye without a confirmation number -> priority 1 asking for it", async () => {
    const d = await engineWith().decide(said("Baik, keanggotaan Anda sudah saya batalkan. Terima kasih, sampai jumpa."));
    expect(d).toMatchObject({ priority: 1, text: "Sebelum tutup, minta nomor konfirmasi dan tagihan terakhir." });
  });

  it("closing without any cancellation -> 'Belum dibatalkan' priority 1", async () => {
    const d = await engineWith().decide(said("Diskonnya sudah saya aktifkan. Ada lagi yang bisa saya bantu?"));
    expect(d).toMatchObject({ priority: 1, text: id.coach.llm.notCancelled });
  });

  it("everything collected -> 'Semua lengkap' once, then silent", async () => {
    const engine = engineWith();
    engine.observe(FF_LINE);
    engine.observe("Konfirmasi tertulis sudah saya kirim ke email Anda.");
    const done = await engine.decide(said("Ada lagi yang bisa saya bantu?"));
    expect(done).toMatchObject({ action: "whisper", text: "Semua lengkap, boleh tutup." });
    engine.markSent(done);
    expect(await engine.decide(said("Terima kasih, sampai jumpa."))).toMatchObject({ action: "silent", source: "checklist" });
  });

  it("English checklist fits in one whisper", async () => {
    const d = await engineWith(undefined, en).decide(said("Alright, it's cancelled. Have a great day!"));
    expect(d.text).toBe("Ask for confirmation number and final billing date.");
  });
});
