import { describe, expect, it } from "vitest";
import { CoachEngine, MAX_WHISPER_WORDS, type CoachLine, type CoachLlm } from "../src/coach/engine.js";
import { emptyLedger, extractPromoEndDate, extractRegularPrice, observeCallerLine } from "../src/coach/ledger.js";
import { playbookStrings } from "../src/playbooks/index.js";
import type { PlaybookStrings } from "../src/playbooks/types.js";

const id = playbookStrings("cancel-subscription", "id-ID");
const en = playbookStrings("cancel-subscription", "en-US");
const wordCount = (t: string): number => t.trim().split(/\s+/).filter(Boolean).length;

function stubLlm(...outputs: unknown[]): CoachLlm & { calls: number } {
  const llm = {
    calls: 0,
    async decide() {
      const out = outputs[Math.min(llm.calls, outputs.length - 1)];
      llm.calls += 1;
      return out;
    },
  };
  return llm;
}

const whisper = (text: string, tactic = "none", priority = 2) => ({ action: "whisper", text, priority, tactic, ledgerUpdates: [] });

/** Replays a call: each turn is the caller's line, then Dana's; returns the decisions (marked sent). */
async function play(engine: CoachEngine, turns: Array<[user: string, dana: string]>, strings: PlaybookStrings = id) {
  const lines: CoachLine[] = [{ speaker: "opponent", text: strings.opponent.greeting }];
  engine.observe(strings.opponent.greeting);
  const out = [];
  for (const [user, dana] of turns) {
    lines.push({ speaker: "user", text: user }, { speaker: "opponent", text: dana });
    const d = await engine.decide(lines);
    if (d.action === "whisper") engine.markSent(d);
    out.push(d);
  }
  return out;
}

const OFFER = "Sebelum itu, saya ingin menawarkan diskon 50% selama tiga bulan ke depan, apakah itu menarik bagi Anda?";
const ACCEPTED_LINE = "Baik, diskon 50% selama tiga bulan sudah saya catat untuk akun Anda. Apakah ada lagi yang bisa saya bantu?";

describe("whisper length (<= 8 words, 2-word tactic label)", () => {
  it("cuts a long LLM tip at a clause boundary under the label budget", async () => {
    const engine = new CoachEngine({ strings: id, language: "id-ID", llm: stubLlm(whisper("Tidak, terima kasih. Tolong proses pembatalan hari ini juga.", "discount")) });
    const [d] = await play(engine, [["Saya mau batal.", OFFER]]);
    expect(d).toMatchObject({ source: "llm", text: "Diskon retensi. Tidak, terima kasih." });
  });

  it("falls back to the short playbook tip when there is no clean cut", async () => {
    const engine = new CoachEngine({ strings: id, language: "id-ID", llm: stubLlm(whisper("Minta langsung proses pembatalan hari ini juga ya", "reason")) });
    const [d] = await play(engine, [["Saya mau batal.", "Boleh saya tahu apa alasan utama Anda ingin berhenti?"]]);
    expect(d).toMatchObject({ source: "fallback", text: "Tanya alasan. Tak perlu alasan. Ulangi tujuan." });
    expect(d!.reason).toMatch(/tip too long/);
  });

  it.each([
    ["id-ID", id],
    ["en-US", en],
  ] as const)("every playbook whisper and label fits (%s)", (_lang, s) => {
    const labels = s.coach.llm.tactics.map((t) => t.label);
    for (const label of labels) expect(wordCount(label), label).toBe(2);
    for (const rule of s.coach.rules) expect(wordCount(rule.whisper), rule.whisper).toBeLessThanOrEqual(MAX_WHISPER_WORDS - 2);
    const b = s.coach.llm;
    for (const names of [Object.values(b.checklist), Object.values(b.offerChecklist)]) {
      for (const [i, a] of names.entries()) {
        for (const c of names.slice(i + 1)) {
          const text = `${b.checklistPrefix} ${a} ${b.and} ${c}.`;
          expect(wordCount(text), text).toBeLessThanOrEqual(MAX_WHISPER_WORDS);
        }
      }
    }
    for (const t of [b.notCancelled, b.checklistDone, b.acceptAck, b.hesitantNudge]) expect(wordCount(t), t).toBeLessThanOrEqual(MAX_WHISPER_WORDS);
  });
});

describe("caller stance (their own words)", () => {
  const offered = () => ({ ...emptyLedger(), offersMade: ["reason" as const, "discount" as const] });

  it.each(["Iya, saya terima diskonnya.", "Boleh, saya ambil.", "Oke, diskonnya.", "Saya mau coba diskon dulu."])("accepts: %s", (text) => {
    const ledger = offered();
    expect(observeCallerLine(ledger, id.coach.llm, text)).toBe("accepted");
    expect(ledger).toMatchObject({ outcome: "accepted-offer", acceptedOffer: "discount" });
  });

  it.each(["I'll take the discount.", "Okay, the discount then.", "I accept."])("accepts (en): %s", (text) => {
    expect(observeCallerLine(offered(), en.coach.llm, text)).toBe("accepted");
  });

  it.each(["Boleh?", "Dicoba dulu.", "Hmm, boleh juga ya?", "Terima kasih.", "Saya tidak terima diskonnya.", "Saya ingin membatalkan hari ini."])(
    "not an acceptance: %s",
    (text) => {
      const ledger = offered();
      expect(observeCallerLine(ledger, id.coach.llm, text)).not.toBe("accepted");
      expect(ledger.outcome).toBeUndefined();
    },
  );

  it("hesitation needs an offer on the table", () => {
    expect(observeCallerLine(offered(), id.coach.llm, "Boleh?")).toBe("hesitant");
    expect(observeCallerLine(emptyLedger(), id.coach.llm, "Boleh?")).toBeUndefined();
  });

  it("recommit clears an accepted offer; 'tidak mau batal' is not a recommit", () => {
    const ledger = offered();
    observeCallerLine(ledger, id.coach.llm, "Iya, saya terima diskonnya.");
    expect(observeCallerLine(ledger, id.coach.llm, "Saya tidak mau batal kok.")).toBeUndefined();
    expect(ledger.outcome).toBe("accepted-offer");
    expect(observeCallerLine(ledger, id.coach.llm, "Tidak jadi, saya tetap mau batal.")).toBe("recommitted");
    expect(ledger.outcome).toBeUndefined();
  });

  it("reads offer facts from the agent", () => {
    expect(extractRegularPrice("Setelah tiga bulan, harga kembali normal Rp350.000 per bulan.")).toBe("Rp350.000");
    expect(extractRegularPrice("After that it goes back to $49 a month.")).toBe("$49");
    expect(extractPromoEndDate("Promonya berlaku sampai 31 Maret, lalu kembali normal.")).toBe("31 Maret");
    expect(extractPromoEndDate("Harga kembali normal mulai tanggal 5 April.")).toBe("tanggal 5 April");
    expect(extractRegularPrice("Harga normal tidak berubah.")).toBeUndefined();
  });
});

describe("CoachEngine respects the caller's decision (call 2a99dccf9f70)", () => {
  it("accept -> no 'batal' whisper afterwards, offer checklist at closing", async () => {
    const llm = stubLlm(whisper("Tolak tanya alasan, minta batal.", "reason"), whisper("Tegaskan: saya tetap mau batal hari ini.", "discount"));
    const engine = new CoachEngine({ strings: id, language: "id-ID", llm });
    const d = await play(engine, [
      ["Saya ingin membatalkan status member saya.", "Baik, saya mengerti. Boleh saya tahu apa alasan utama Anda ingin berhenti?"],
      ["Saya ingin membatalkan hari ini.", OFFER],
      ["Iya, saya terima diskonnya.", ACCEPTED_LINE],
      ["Terima kasih.", "Sama-sama, semoga Anda tetap semangat berlatih di FlexFit. Selamat siang!"],
    ]);
    expect(engine.ledger).toMatchObject({ outcome: "accepted-offer", acceptedOffer: "discount", cancelled: false });
    expect(d[2]).toMatchObject({ action: "whisper", source: "checklist", text: "Sebelum tutup, minta harga normal dan akhir promo." });
    for (const later of d.slice(2)) expect(later.text).not.toMatch(/batal/i);
    for (const x of d) expect(wordCount(x.text)).toBeLessThanOrEqual(MAX_WHISPER_WORDS);
  });

  it("accept mid-call -> one light ack, then LLM 'cancel' pushes are dropped; reference is not a cancellation", async () => {
    const llm = stubLlm(whisper("Tolak, minta batal hari ini.", "discount"), whisper("Jangan ambil diskon, minta batal.", "none"));
    const engine = new CoachEngine({ strings: id, language: "id-ID", llm });
    const d = await play(engine, [
      ["Saya mau batal.", OFFER],
      ["Oke, diskonnya.", "Baik, saya aktifkan sekarang ya."],
      ["Iya.", "Diskon sudah aktif."],
      ["Nomornya?", "Nomor referensi diskon Anda DS-7710. Setelah tiga bulan harga kembali normal Rp350.000."],
    ]);
    expect(d[1]).toMatchObject({ action: "whisper", text: id.coach.llm.acceptAck, priority: 1 });
    expect(d[2]).toMatchObject({ action: "silent", source: "llm" });
    expect(d[2]!.reason).toMatch(/caller accepted/);
    expect(engine.ledger).toMatchObject({ offerReference: "DS-7710", regularPrice: "Rp350.000", cancelled: false });
    expect(engine.ledger.confirmationNumber).toBeUndefined();
    expect(d[3]).toMatchObject({ source: "checklist", text: "Sebelum tutup, minta akhir promo." });
  });

  it("without an LLM, the keyword fallback stays quiet after an acceptance", async () => {
    const engine = new CoachEngine({ strings: id, language: "id-ID" });
    const d = await play(engine, [
      ["Saya mau batal.", OFFER],
      ["Saya ambil diskonnya.", "Baik."],
      ["Ya.", "Kami juga punya promo cuti gratis, bagaimana?"],
    ]);
    expect(d[1]!.text).toBe(id.coach.llm.acceptAck);
    expect(d[2]).toMatchObject({ action: "silent", source: "fallback" });
  });

  it("hesitant -> one nudge only; recommit -> back to the cancel goal and checklist", async () => {
    const llm = stubLlm(
      whisper("Tolak, minta batal hari ini.", "discount"),
      { action: "silent", text: "", priority: 2, tactic: "none", ledgerUpdates: [] },
      whisper("Tolak cutinya.", "pause"),
    );
    const engine = new CoachEngine({ strings: id, language: "id-ID", llm });
    const d = await play(engine, [
      ["Saya mau batalkan keanggotaan.", OFFER],
      ["Boleh?", "Tentu, diskon 50% bisa langsung kami terapkan. Mau saya aktifkan?"],
      ["Dicoba dulu.", "Saya pastikan ya, Anda mau mencoba diskon ini?"],
      ["Tidak jadi, saya tetap mau batal.", "Baik, bagaimana kalau cuti gratis satu bulan?"],
      ["Tidak, batalkan saja.", "Baik, sudah saya proses: nomor konfirmasi FF-5532, tagihan terakhir tanggal 28."],
    ]);
    const nudges = d.filter((x) => x.text === id.coach.llm.hesitantNudge);
    expect(nudges).toHaveLength(1);
    expect(d[1]).toMatchObject({ text: "Masih mau batal? Tegaskan.", priority: 1 });
    expect(d[3]!.text).toBe("Tawaran cuti. Tolak cutinya.");
    expect(d[4]).toMatchObject({ source: "checklist", text: "Sebelum tutup, minta konfirmasi email." }); // name "Dana" came with the greeting
    expect(engine.ledger).toMatchObject({ cancelled: true, confirmationNumber: "FF-5532" });
  });

  it("accept then change of mind -> cancel coaching resumes", async () => {
    const engine = new CoachEngine({ strings: id, language: "id-ID" });
    const d = await play(engine, [
      ["Saya mau batal.", OFFER],
      ["Iya, saya terima diskonnya.", "Baik, saya catat."],
      ["Eh, tidak jadi, saya tetap mau batal.", "Yakin? Kami bisa beri cuti gratis."],
      ["Yakin.", "Baik. Ada lagi yang bisa saya bantu?"],
    ]);
    expect(engine.ledger.outcome).toBeUndefined();
    expect(d[2]!.text).toBe("Tawaran cuti. Tolak cutinya. Minta batal penuh.");
    expect(d[3]!.text).toBe(id.coach.llm.notCancelled);
  });
});
