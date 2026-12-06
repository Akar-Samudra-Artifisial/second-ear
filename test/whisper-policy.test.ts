import { describe, expect, it } from "vitest";
import { spokenReply } from "../src/llm/anthropic.js";
import { nextFallbackLine, playbookStrings } from "../src/playbooks/index.js";
import { WhisperPolicy, type WhisperDecision } from "../src/playbooks/whisper-policy.js";

const id = playbookStrings("cancel-subscription", "id-ID");
const DEFAULT = id.coach.defaultWhisper; // "Tetap tegas. Minta nomor konfirmasi."
const KEEP_SHORT = "Tak perlu alasan. Ulangi tujuan.";

/** Opponent says `text`; the whisper becomes due right away (no newer turn in between). */
function sayAndDecide(policy: WhisperPolicy, text: string): WhisperDecision {
  const turn = policy.opponentSpoke(text);
  const decision = policy.decide(turn, text);
  if (decision.send) policy.markSent(turn, decision.text);
  return decision;
}

const sent = (d: WhisperDecision): string | undefined => (d.send ? d.text : undefined);

describe("WhisperPolicy (call 2, session 070052dc2f4e)", () => {
  it("does not repeat the same whisper within 3 opponent turns, then allows it again", () => {
    const p = new WhisperPolicy(id);
    expect(sent(sayAndDecide(p, "Boleh saya tahu alasannya?"))).toBe(KEEP_SHORT);
    expect(sayAndDecide(p, "Boleh saya tahu kenapa Anda ingin berhenti?")).toMatchObject({ send: false });
    expect(sent(sayAndDecide(p, "Ada diskon lima puluh persen."))).toMatch(/^Tolak\. Katakan/);
    expect(sent(sayAndDecide(p, "Kenapa tidak dicoba dulu?"))).toBe(KEEP_SHORT); // 3 turns later
  });

  it("drops a whisper that is due after the opponent already spoke again (no two in a row)", () => {
    const p = new WhisperPolicy(id);
    const t1 = p.opponentSpoke("Boleh saya tahu alasannya?");
    const t2 = p.opponentSpoke("Ada diskon lima puluh persen.");
    expect(p.decide(t1, "Boleh saya tahu alasannya?")).toEqual({ send: false, reason: "stale (opponent spoke again)" });
    const d2 = p.decide(t2, "Ada diskon lima puluh persen.");
    expect(sent(d2)).toMatch(/^Tolak\. Katakan/);
    if (d2.send) p.markSent(t2, d2.text);
    expect(p.decide(t2, "Ada diskon lima puluh persen.")).toMatchObject({ send: false });
  });

  it("stops asking for a confirmation number once it was given or Dana says goodbye", () => {
    const p = new WhisperPolicy(id);
    expect(sent(sayAndDecide(p, "Terima kasih telah menghubungi FlexFit."))).toBe(DEFAULT);
    expect(sent(sayAndDecide(p, "Ada diskon lima puluh persen."))).toMatch(/Tolak/);
    expect(sent(sayAndDecide(p, "Pembatalannya saya proses. Nomor konfirmasinya FF-4821."))).toMatch(/Ulangi nomornya/);
    expect(sayAndDecide(p, "Ada lagi yang bisa saya bantu? Sampai jumpa.")).toEqual({
      send: false,
      reason: "goal reached; default tip suppressed",
    });
    expect(sayAndDecide(p, "Baik.")).toMatchObject({ send: false });
  });

  it("does not record a whisper that was not delivered", () => {
    const p = new WhisperPolicy(id);
    const t1 = p.opponentSpoke("Halo.");
    expect(sent(p.decide(t1, "Halo."))).toBe(DEFAULT); // coach socket missing: markSent not called
    expect(sent(sayAndDecide(p, "Halo lagi."))).toBe(DEFAULT);
  });
});

describe("nextFallbackLine", () => {
  const steps = id.opponent.fallbackSteps.map((s) => s.line);

  it("starts with the first tactic", () => {
    expect(nextFallbackLine(id, [id.opponent.greeting])).toBe(steps[0]);
  });

  it("does not ask why again when the LLM already asked (call 2 log)", () => {
    const said = [
      id.opponent.greeting,
      "Baik, saya mengerti Anda ingin membatalkan keanggotaan. Boleh saya tahu dulu, apa alasan utamanya?",
      "Saya paham, Kak. Sebelum saya proses, ada diskon 50% selama tiga bulan.",
    ];
    expect(nextFallbackLine(id, said)).toBe(steps[2]); // pause offer, not "kenapa Anda ingin berhenti?"
  });

  it("advances through its own scripted lines and ends with the closing line", () => {
    const said: string[] = [];
    for (const expected of steps) {
      const line = nextFallbackLine(id, said);
      expect(line).toBe(expected);
      said.push(line);
    }
    expect(nextFallbackLine(id, said)).toBe(id.opponent.closingLine);
  });
});

describe("spokenReply", () => {
  it("keeps at most two sentences", () => {
    expect(spokenReply("Satu. Dua? Tiga!", false)).toBe("Satu. Dua?");
  });

  it("drops an unfinished sentence when the output was truncated", () => {
    expect(spokenReply("Baik, saya proses. Baik, saya mengerti Anda", true)).toBe("Baik, saya proses.");
    expect(spokenReply("Baik, saya mengerti Anda", true)).toBe("");
  });

  it("keeps a complete reply without final punctuation when not truncated", () => {
    expect(spokenReply("Nomor konfirmasinya FF-4821", false)).toBe("Nomor konfirmasinya FF-4821");
  });
});
