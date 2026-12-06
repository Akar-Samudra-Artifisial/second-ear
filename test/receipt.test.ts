import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import express, { type Request } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyLedger, occursIn } from "../src/coach/ledger.js";
import { speechDurationMs } from "../src/relay/protocol.js";
import { playbookStrings } from "../src/playbooks/index.js";
import type { ReceiptOutcome } from "../src/playbooks/types.js";
import {
  buildReceipt,
  newReceiptCode,
  normalizeReceiptCode,
  RECEIPT_CODE_ALPHABET,
  summarizeReceipt,
  validateReceiptOutput,
  type Receipt,
  type ReceiptLlm,
} from "../src/receipt/builder.js";
import { clientIp, IpRateLimiter, NOT_FOUND_HTML, receiptRouter, renderReceipt } from "../src/receipt/page.js";
import {
  MAX_RECAP_POINTS,
  RECAP_GRACE_MS,
  RECAP_MAX_MS,
  recapDurationMs,
  RecapService,
  recapPoints,
  recapText,
  SPELLED_CHAR_MS,
  spellCode,
} from "../src/receipt/recap.js";
import { ReceiptStore, STALE_TMP_MS } from "../src/receipt/store.js";
import { SessionStore } from "../src/session/store.js";
import type { Language, Session, Speaker, TranscriptLine } from "../src/session/types.js";
import { Orchestrator, type ConferenceApi } from "../src/twilio/orchestrator.js";
import { handleConferenceStatus } from "../src/twilio/status.js";

/** Transcript with one line per second, starting at t=1000 (the intake goal line comes first). */
function transcript(lines: Array<[Speaker, string]>): TranscriptLine[] {
  return [
    { speaker: "user", text: "INTAKE GOAL +6281234567890", at: 0 },
    ...lines.map(([speaker, text], i) => ({ speaker, text, at: 1_000 + i * 1_000 })),
  ];
}

const CALLS: Record<Language, Record<Exclude<ReceiptOutcome, "unresolved">, TranscriptLine[]>> = {
  "id-ID": {
    cancelled: transcript([
      ["opponent", "Terima kasih telah menghubungi FlexFit, saya Dana dari layanan anggota. Ada yang bisa saya bantu?"],
      ["user", "Saya mau batal hari ini."],
      ["opponent", "Sebelum itu, saya bisa memberi diskon lima puluh persen untuk tiga bulan ke depan."],
      ["user", "Tidak, batalkan saja hari ini."],
      ["opponent", "Baik, sudah saya proses: nomor konfirmasi FF-5532, tagihan terakhir tanggal 28. Saya kirim konfirmasinya ke email Anda."],
    ]),
    "accepted-offer": transcript([
      ["opponent", "Terima kasih telah menghubungi FlexFit, saya Dana dari layanan anggota. Ada yang bisa saya bantu?"],
      ["user", "Saya ingin membatalkan hari ini."],
      ["opponent", "Sebelum itu, saya ingin menawarkan diskon 50% selama tiga bulan ke depan."],
      ["user", "Iya, saya terima diskonnya."],
      ["opponent", "Baik, diskon sudah saya aktifkan. Setelah itu harga kembali normal Rp350.000 per bulan."],
      ["user", "Nomor referensinya?"],
      ["opponent", "Nomor referensi diskon Anda DS-7710. Promonya berlaku sampai 31 Maret. Selamat siang!"],
    ]),
  },
  "en-US": {
    cancelled: transcript([
      ["opponent", "Thanks for calling FlexFit, this is Dana from member services. How can I help you today?"],
      ["user", "I want to cancel my membership today."],
      ["opponent", "How about a free pause instead? You can freeze your membership for up to three months."],
      ["user", "No, please cancel it now."],
      ["opponent", "Alright, I can process that for you. Your confirmation number is F F 4 8 2 1, and your final billing date is the 28th."],
    ]),
    "accepted-offer": transcript([
      ["opponent", "Thanks for calling FlexFit, this is Dana from member services. How can I help you today?"],
      ["user", "I want to cancel my membership."],
      ["opponent", "Before you go, I can offer you fifty percent off for the next three months."],
      ["user", "Okay, I'll take the discount."],
      ["opponent", "Great, it's active. After that it goes back to $39.99 a month, and the promo runs until March 31."],
      ["user", "And a reference number?"],
      ["opponent", "Your reference number is DS-7710. Have a great day!"],
    ]),
  },
};

const EXPECTED: Record<Language, Record<Exclude<ReceiptOutcome, "unresolved">, string[]>> = {
  "id-ID": { cancelled: ["FF-5532", "28", "email"], "accepted-offer": ["DS-7710", "31 Maret", "Rp350.000"] },
  "en-US": { cancelled: ["FF-4821", "28th"], "accepted-offer": ["DS-7710", "March 31", "$39.99"] },
};

const build = (language: Language, lines: TranscriptLine[], extra: Partial<Parameters<typeof buildReceipt>[0]> = {}): Receipt =>
  buildReceipt({ code: "K7M4Q2", language, playbookId: "cancel-subscription", transcript: lines, now: 5_000, ...extra });

describe("receipt builder", () => {
  for (const language of ["id-ID", "en-US"] as const) {
    for (const outcome of ["cancelled", "accepted-offer"] as const) {
      it(`${language} ${outcome}: outcome, verified commitments with quote + time, recap <= 3 points`, () => {
        const receipt = build(language, CALLS[language][outcome]);
        expect(receipt.outcome).toBe(outcome);
        const values = receipt.commitments.map((c) => c.value);
        for (const v of EXPECTED[language][outcome]) expect(values).toContain(v);
        for (const c of receipt.commitments) {
          expect(c.quote.length).toBeGreaterThan(0);
          expect(c.atSec).toBeGreaterThanOrEqual(0);
        }
        // The intake goal line is not part of the call; the call starts at the counterpart's greeting.
        expect(receipt.timeline[0]?.speaker).toBe("opponent");
        expect(receipt.timeline[0]?.atSec).toBe(0);
        expect(receipt.tactics.length).toBeGreaterThan(0);
        const strings = playbookStrings("cancel-subscription", language);
        const points = recapPoints(receipt, strings);
        expect(points.length).toBeGreaterThan(0);
        expect(points.length).toBeLessThanOrEqual(MAX_RECAP_POINTS);
        const text = recapText(receipt, strings, "https://second-ear.example");
        expect(text).toContain("K, 7, M, 4, Q, 2");
        expect(text).toContain("second-ear.example");
        // No caller number, CallSid or session id in what gets stored/served.
        const json = JSON.stringify(receipt);
        expect(json).not.toMatch(/\+62|CA[0-9a-f]{6}|INTAKE GOAL/);
      });
    }
  }

  it("cancelled recap spells the confirmation number; accepted recap names offer, promo and reference", () => {
    const id = playbookStrings("cancel-subscription", "id-ID");
    expect(recapPoints(build("id-ID", CALLS["id-ID"].cancelled), id)).toEqual([
      "Dibatalkan, nomor konfirmasi F F 5 5 3 2.",
      "Tagihan terakhir tanggal 28.",
      "Konfirmasi tertulis lewat email.",
    ]);
    expect(recapPoints(build("id-ID", CALLS["id-ID"]["accepted-offer"]), id)).toEqual([
      "Anda menerima diskon.",
      "Promo sampai 31 Maret, lalu Rp350.000.",
      "Nomor referensi D S 7 7 1 0.",
    ]);
  });

  it("recap fits 25 s with the code spelled twice (>= 300 ms per spelled char); points dropped first", () => {
    for (const language of ["id-ID", "en-US"] as const) {
      const strings = playbookStrings("cancel-subscription", language);
      for (const outcome of ["cancelled", "accepted-offer"] as const) {
        const text = recapText(build(language, CALLS[language][outcome]), strings, "second-ear.bayutrisnapati.my.id");
        expect(recapDurationMs(text) + RECAP_GRACE_MS).toBeLessThanOrEqual(RECAP_MAX_MS);
        expect(text.split("K, 7, M, 4, Q, 2").length - 1).toBe(2);
      }
    }
    expect(recapDurationMs("K, 7, M, 4, Q, 2") - speechDurationMs("K, 7, M, 4, Q, 2")).toBe(6 * SPELLED_CHAR_MS);
    // A recap that does not fit loses outcome points, never the code.
    const base = playbookStrings("cancel-subscription", "id-ID");
    const wordy = { ...base, receipt: { ...base.receipt, recap: { ...base.receipt.recap, intro: "kata ".repeat(8).trim() + "." } } };
    const receipt = build("id-ID", CALLS["id-ID"].cancelled);
    const text = recapText(receipt, wordy, "second-ear.bayutrisnapati.my.id");
    expect(recapDurationMs(text) + RECAP_GRACE_MS).toBeLessThanOrEqual(RECAP_MAX_MS);
    expect(text.split("K, 7, M, 4, Q, 2").length - 1).toBe(2);
    expect(text).toContain("Dibatalkan, nomor konfirmasi F F 5 5 3 2.");
    expect(text).not.toContain("Tagihan terakhir");
    expect(text).not.toContain("Konfirmasi tertulis lewat email.");
  });

  it("anti-hallucination: a ledger value the agent never said is dropped (and cannot make it 'cancelled')", () => {
    const ledger = { ...emptyLedger(), cancelled: true, confirmationNumber: "FF-9999", finalBillingDate: "30", agentName: "Dana" };
    const lines = transcript([
      ["opponent", "Thanks for calling FlexFit, this is Dana from member services."],
      ["user", "Cancel it. My number is FF-9999."],
      ["opponent", "Alright, it's done. Goodbye."],
    ]);
    const receipt = build("en-US", lines, { ledger });
    expect(receipt.outcome).toBe("unresolved");
    expect(receipt.commitments.map((c) => c.value)).toEqual(["Dana"]);
    expect(recapPoints(receipt, playbookStrings("cancel-subscription", "en-US"))[0]).toBe("No cancellation was confirmed.");
  });

  it("LLM output: commitments only when verbatim in the agent's words; summary with an unknown figure is rejected", () => {
    const receipt = build("id-ID", CALLS["id-ID"].cancelled);
    const out = validateReceiptOutput(
      {
        summary: "Dibatalkan dengan nomor FF-1234.",
        commitments: [
          { what: "Diskon", value: "lima puluh persen" }, // said by the agent: kept
          { what: "Refund", value: "Rp100.000" }, // never said
          { what: "Tujuan", value: "batalkan saja hari ini" }, // said by the caller only
          { what: "Nomor", value: "FF-5532" }, // already on the receipt: skipped
          { what: "Durasi", value: "tiga bulan", deadline: "1 Januari" }, // deadline invented
        ],
      },
      receipt,
    );
    expect(out.summary).toBeUndefined();
    expect(out.commitments.map((c) => c.value)).toEqual(["lima puluh persen"]);
    expect(out.commitments[0]?.source).toBe("llm");
    expect(out.rejected.join(" ")).toMatch(/FF-1234/);
    expect(out.rejected.join(" ")).toMatch(/Rp100\.000/);
    expect(out.rejected.join(" ")).toMatch(/batalkan saja/);
    expect(out.rejected.join(" ")).toMatch(/1 Januari/);
  });

  it("summarizeReceipt uses a valid LLM summary, falls back on error and on timeout", async () => {
    const receipt = build("en-US", CALLS["en-US"].cancelled);
    const ok: ReceiptLlm = { summarize: async () => ({ summary: "Dana cancelled it; confirmation FF-4821, last bill the 28th.", commitments: [] }) };
    const enriched = await summarizeReceipt(receipt, ok);
    expect(enriched.summarySource).toBe("llm");
    expect(enriched.summary).toContain("FF-4821");

    const failing: ReceiptLlm = { summarize: async () => Promise.reject(new Error("boom")) };
    expect(await summarizeReceipt(receipt, failing)).toBe(receipt);

    const hanging: ReceiptLlm = { summarize: ({ signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))) };
    const log = vi.fn();
    expect(await summarizeReceipt(receipt, hanging, { timeoutMs: 20, log })).toBe(receipt);
    expect(log.mock.calls[0]?.[0]).toMatch(/timeout after 20 ms/);
  });

  it("numbers need digit boundaries: '5' is not in '150', but '28' is in '28, 2026'", () => {
    expect(occursIn("5", "Biayanya Rp150.000.")).toBe(false);
    expect(occursIn("15", "Biayanya 150 ribu.")).toBe(false);
    expect(occursIn("50", "nomor 150")).toBe(false);
    expect(occursIn("5", "Diskon 5 persen.")).toBe(true);
    expect(occursIn("28", "tanggal 28, 2026")).toBe(true);
    expect(occursIn("FF-4821", "number is F F 4 8 2 1, and")).toBe(true);
    expect(occursIn("Rp350.000", "harga normal Rp350.000 per bulan")).toBe(true);
    expect(occursIn("$39.99", "back to $39.99 a month")).toBe(true);
    expect(occursIn("482", "FF-4821")).toBe(false);
    // Receipt: a summary/commitment figure that is only part of a bigger number is rejected.
    const lines = transcript([
      ["opponent", "Thanks for calling FlexFit, this is Dana."],
      ["opponent", "The cancellation fee is $150, your confirmation number is FF-4821."],
    ]);
    const receipt = build("en-US", lines);
    const out = validateReceiptOutput({ summary: "You pay $5 now.", commitments: [{ what: "Fee", value: "5", deadline: "" }] }, receipt);
    expect(out.summary).toBeUndefined();
    expect(out.commitments).toEqual([]);
  });

  it("codes: 6 chars from an alphabet without 0/O/1/I/L; normalisation", () => {
    for (let i = 0; i < 200; i += 1) {
      const code = newReceiptCode();
      expect(code).toMatch(/^[A-Z2-9]{6}$/);
      expect(code).not.toMatch(/[01OIL]/);
      for (const ch of code) expect(RECEIPT_CODE_ALPHABET).toContain(ch);
    }
    expect(normalizeReceiptCode(" k7m-4q2 ")).toBe("K7M4Q2");
    expect(normalizeReceiptCode("K7M4Q")).toBeUndefined();
    expect(normalizeReceiptCode("K7M4QO")).toBeUndefined(); // O is not in the alphabet
    expect(normalizeReceiptCode("../../x")).toBeUndefined();
    expect(spellCode("FF-4821", " ")).toBe("F F 4 8 2 1");
  });
});

describe("receipt page", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "se-receipt-test-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function serve(store: ReceiptStore, limiter?: IpRateLimiter) {
    const app = express();
    app.use(receiptRouter(store, limiter));
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { base, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
  }

  it("escapes everything that came from the call (no XSS)", () => {
    const lines = transcript([
      ["opponent", 'Hi, this is Dana. <script>alert("x")</script>'],
      ["user", "<img src=x onerror=alert(1)>"],
      ["opponent", "Your confirmation number is FF-4821 <b>now</b>. It's cancelled, goodbye."],
    ]);
    const html = renderReceipt(build("en-US", lines));
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<b>now</b>");
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("FF-4821");
    expect(html).toMatch(/Demo/);
  });

  it("renders in the session language with commitments, tactics and the disclaimer", () => {
    const html = renderReceipt(build("id-ID", CALLS["id-ID"]["accepted-offer"]));
    expect(html).toContain('<html lang="id">');
    expect(html).toContain("Tawaran diterima");
    expect(html).toContain("Nomor referensi tawaran");
    expect(html).toContain("DS-7710");
    expect(html).toContain("Diskon retensi");
    expect(html).toContain("bot");
  });

  it("renders metadata (playbook, created, version, accepted offer, commitment kind/source) escaped", () => {
    const base = build("id-ID", CALLS["id-ID"]["accepted-offer"]);
    expect(base.acceptedOffer).toBeDefined();
    const html = renderReceipt(base);
    expect(html).toContain("Tawaran yang diterima");
    expect(html).toContain(base.tactics.find((x) => x.code === base.acceptedOffer)?.label ?? String(base.acceptedOffer));
    expect(html).toContain(`>${base.playbookId}<`);
    expect(html).toContain(">v1<");
    expect(html).toContain("UTC");
    expect(html).toContain(base.commitments[0]!.kind);
    expect(html).toMatch(/Dicatat langsung oleh pelatih|Diekstrak AI/);

    const evil = renderReceipt({
      ...base,
      playbookId: '<img src=x onerror="alert(1)">',
      acceptedOffer: "<svg onload=alert(2)>" as never,
      tactics: [],
      commitments: base.commitments.map((c) => ({ ...c, kind: "<script>k</script>" as never })),
    });
    expect(evil).not.toContain("<img src=x");
    expect(evil).not.toContain("<svg onload");
    expect(evil).not.toContain("<script>k");
    expect(evil).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(evil).toContain("&lt;svg onload=alert(2)&gt;");
    expect(evil).toContain("&lt;script&gt;k&lt;/script&gt;");
    expect(evil).not.toMatch(/<script/);
  });

  it("200 for a stored code (any case), one identical 404 for unknown, malformed and expired codes", async () => {
    let now = 1_000_000;
    const store = new ReceiptStore(dir, 7 * 86_400_000, () => now);
    const receipt = build("en-US", CALLS["en-US"].cancelled, { now });
    await store.save(receipt);
    const { base, close } = await serve(store);
    try {
      const ok = await fetch(`${base}/r/k7m4q2`);
      expect(ok.status).toBe(200);
      expect(ok.headers.get("content-type")).toMatch(/text\/html/);
      expect(ok.headers.get("content-security-policy")).toContain("default-src 'none'");
      expect(ok.headers.get("cache-control")).toContain("no-store");
      expect(await ok.text()).toContain("FF-4821");

      const bodies: string[] = [];
      for (const code of ["ZZZZZZ", "abc", "..%2F..%2Fetc%2Fpasswd", "K7M4Q2K7M4Q2"]) {
        const res = await fetch(`${base}/r/${code}`);
        expect(res.status).toBe(404);
        bodies.push(await res.text());
      }
      now += 7 * 86_400_000 + 1; // expired
      const expired = await fetch(`${base}/r/K7M4Q2`);
      expect(expired.status).toBe(404);
      bodies.push(await expired.text());
      expect(new Set(bodies)).toEqual(new Set([NOT_FOUND_HTML]));
    } finally {
      await close();
    }
  });

  it("rate limits per IP", async () => {
    const store = new ReceiptStore(dir);
    const { base, close } = await serve(store, new IpRateLimiter(3, 60_000));
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 5; i += 1) statuses.push((await fetch(`${base}/r/ZZZZZZ`)).status);
      expect(statuses).toEqual([404, 404, 404, 429, 429]);
    } finally {
      await close();
    }
  });

  it("clientIp: only X-Real-IP, only from a trusted proxy; XFF / CF-Connecting-IP never", () => {
    const req = (peer: string, headers: Record<string, string>) =>
      ({ socket: { remoteAddress: peer }, get: (name: string) => headers[name.toLowerCase()] }) as unknown as Request;
    const spoof = { "x-forwarded-for": "1.1.1.1", "cf-connecting-ip": "2.2.2.2" };
    expect(clientIp(req("127.0.0.1", spoof))).toBe("127.0.0.1");
    expect(clientIp(req("127.0.0.1", { ...spoof, "x-real-ip": "203.0.113.7" }))).toBe("203.0.113.7");
    // Direct client (not the proxy): its headers are ignored.
    expect(clientIp(req("198.51.100.9", { "x-real-ip": "203.0.113.7" }))).toBe("198.51.100.9");
    // TRUST_PROXY (pasta: the proxy is not loopback inside the container).
    expect(clientIp(req("10.0.2.2", { ...spoof, "x-real-ip": "203.0.113.7" }), true)).toBe("203.0.113.7");
    expect(clientIp(req("10.0.2.2", spoof), true)).toBe("10.0.2.2");
  });

  it("store: purge removes stale temp files (> 1 h) but keeps fresh ones", async () => {
    const store = new ReceiptStore(dir, 7 * 86_400_000);
    await writeFile(path.join(dir, ".AAAAAA.1.tmp"), "{");
    await writeFile(path.join(dir, ".BBBBBB.2.tmp"), "{");
    const old = new Date(Date.now() - STALE_TMP_MS - 60_000);
    await utimes(path.join(dir, ".AAAAAA.1.tmp"), old, old);
    expect(await store.purge()).toBe(1);
    expect(await readdir(dir)).toEqual([".BBBBBB.2.tmp"]);
  });

  it("store: purge removes only expired receipts", async () => {
    let now = 0;
    const store = new ReceiptStore(dir, 1_000, () => now);
    await store.save(build("en-US", CALLS["en-US"].cancelled, { code: "AAAAAA", now: 0 }));
    now = 900;
    await store.save(build("en-US", CALLS["en-US"].cancelled, { code: "BBBBBB", now: 900 }));
    now = 1_500;
    expect(await store.purge()).toBe(1);
    expect((await readdir(dir)).sort()).toEqual(["BBBBBB.json"]);
    expect(await store.get("BBBBBB")).toBeDefined();
  });
});

describe("recap flow", () => {
  function liveSession(store: SessionStore, language: Language = "id-ID"): Session {
    const s = store.create({ callerNumber: "+6281200000000", mode: "demo", playbookId: "cancel-subscription", language, userCallSid: "CAuser" });
    s.status = "live";
    s.conferenceSid = "CFconf";
    s.participantsRequested = true;
    s.transcript.push(...CALLS[language].cancelled);
    return s;
  }

  function fakeApi() {
    const completed: number[] = [];
    const api: ConferenceApi = {
      conferences: () => ({
        participants: { create: async () => ({ callSid: "CAx" }) },
        update: async () => {
          completed.push(Date.now());
          return {};
        },
      }),
      calls: () => ({ update: async () => ({}) }),
    };
    return { api, completed };
  }

  const cfg = { host: "h.example", from: "+1555", mockAppSid: "APm", coachAppSid: "APc", timeLimitSec: 360 };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => vi.useRealTimers());

  it("counterpart leaves -> recap spoken, conference closed after the recap", async () => {
    const store = new SessionStore();
    const s = liveSession(store);
    const { api, completed } = fakeApi();
    const recap = vi.fn(async () => 9_000);
    const orch = new Orchestrator(store, () => api, cfg, recap);
    await handleConferenceStatus({ StatusCallbackEvent: "participant-leave", FriendlyName: `se-${s.id}`, ParticipantLabel: "opponent", CallSid: "CAopp" }, store, orch);
    expect(recap).toHaveBeenCalledTimes(1);
    expect(s.status).toBe("live");
    await vi.advanceTimersByTimeAsync(8_999);
    expect(completed).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(completed).toEqual([1_009_000]);
    expect(s.status).toBe("ended");
    // A duplicate leave event does not recap again.
    await orch.onOpponentLeft(s);
    expect(recap).toHaveBeenCalledTimes(1);
  });

  it(`never keeps the call open longer than ${RECAP_MAX_MS} ms, even for a slow recap`, async () => {
    const store = new SessionStore();
    const s = liveSession(store);
    const { api, completed } = fakeApi();
    const orch = new Orchestrator(store, () => api, cfg, async () => 60_000);
    await orch.onOpponentLeft(s);
    await vi.advanceTimersByTimeAsync(RECAP_MAX_MS);
    expect(completed).toEqual([1_000_000 + RECAP_MAX_MS]);

    const s2 = liveSession(store);
    const stuck = new Orchestrator(store, () => api, cfg, () => new Promise<number | undefined>(() => undefined));
    const done = stuck.onOpponentLeft(s2);
    await vi.advanceTimersByTimeAsync(RECAP_MAX_MS);
    await done;
    expect(s2.status).toBe("ended");
  });

  it("nothing spoken -> ends right away; caller hangs up during the recap -> ends once", async () => {
    const store = new SessionStore();
    const { api, completed } = fakeApi();
    const silent = new Orchestrator(store, () => api, cfg, async () => undefined);
    const s = liveSession(store);
    await silent.onOpponentLeft(s);
    expect(completed).toHaveLength(1);

    const orch = new Orchestrator(store, () => api, cfg, async () => 10_000);
    const s2 = liveSession(store);
    await orch.onOpponentLeft(s2);
    await handleConferenceStatus({ StatusCallbackEvent: "participant-leave", FriendlyName: `se-${s2.id}`, ParticipantLabel: "user", CallSid: "CAuser" }, store, orch);
    expect(completed).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(completed).toHaveLength(2);
  });

  it("RecapService: stores the receipt, speaks recap + code once, enriches with the LLM summary", async () => {
    vi.useRealTimers();
    const dir = await mkdtemp(path.join(tmpdir(), "se-recap-test-"));
    try {
      const receipts = new ReceiptStore(dir);
      const spoken: string[] = [];
      const llm: ReceiptLlm = { summarize: async () => ({ summary: "Keanggotaan dibatalkan, nomor FF-5532.", commitments: [] }) };
      const service = new RecapService({ receipts, speak: (_id, text) => (spoken.push(text), true), llm });
      const store = new SessionStore();
      const s = liveSession(store);
      const result = await service.run(s, "second-ear.example");
      expect(result).toBeDefined();
      expect(result!.waitMs).toBeGreaterThan(0);
      expect(result!.waitMs).toBeLessThanOrEqual(RECAP_MAX_MS);
      expect(spoken).toEqual([result!.text]);
      expect(result!.text).toContain("F F 5 5 3 2");
      expect(result!.text).toContain(spellCode(result!.code));
      expect(s.receiptCode).toBe(result!.code);
      await Promise.all(service.pending);
      const stored = await receipts.get(result!.code);
      expect(stored?.summarySource).toBe("llm");
      expect(stored?.outcome).toBe("cancelled");
      expect(await service.run(s, "second-ear.example")).toBeUndefined(); // once per session
      const mute = new RecapService({ receipts, speak: () => false });
      expect(await mute.run(liveSession(store), "h")).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
