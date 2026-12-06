import { describe, expect, it } from "vitest";
import { getPlaybook, pickWhisper, playbookStrings } from "../src/playbooks/index.js";
import { LANGUAGES } from "../src/session/types.js";

describe("playbooks", () => {
  it("falls back to cancel-subscription for unknown ids", () => {
    expect(getPlaybook("nope").id).toBe("cancel-subscription");
  });

  it("has every spoken string in every language", () => {
    for (const language of LANGUAGES) {
      const s = playbookStrings("cancel-subscription", language);
      expect(s.intake.greeting.length).toBeGreaterThan(10);
      expect(s.opponent.greeting).toContain("Dana");
      expect(s.opponent.fallbackSteps.length).toBeGreaterThan(2);
      for (const step of s.opponent.fallbackSteps) expect(step.covers.test(step.line)).toBe(true);
      expect(s.coach.doneWhen.test(s.opponent.closingLine)).toBe(true);
      expect(s.coach.doneWhen.test(s.opponent.fallbackSteps.at(-1)?.line ?? "")).toBe(true);
      expect(s.coach.defaultWhisper.length).toBeGreaterThan(5);
      expect(s.disclosure).toMatch(/AI/);
    }
  });

  it("picks a whisper from what the opponent said", () => {
    const en = playbookStrings("cancel-subscription", "en-US");
    expect(pickWhisper(en, "I can offer you fifty percent off")).toBe("Decline. Say: cancel today, please.");
    expect(pickWhisper(en, "How about a free pause instead?")).toBe("Decline. You want a full cancellation.");
    expect(pickWhisper(en, "Lovely weather today")).toBe("Stay firm. Ask for a confirmation number.");
    const id = playbookStrings("cancel-subscription", "id-ID");
    expect(pickWhisper(id, "Saya bisa beri diskon lima puluh persen")).toBe("Tolak. Katakan: saya mau batal.");
    expect(pickWhisper(id, "Cuaca bagus")).toBe("Tetap tegas. Minta nomor konfirmasi.");
  });
});
