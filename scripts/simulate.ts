/**
 * Local end-to-end simulation WITHOUT Twilio: starts the server in-process (signature check off,
 * fake Twilio REST client), then plays the ConversationRelay side over WebSockets:
 *   inbound TwiML -> intake relay (expects `end` + handoffData) -> after-intake TwiML ->
 *   conference participant-join -> mock (Dana) + coach legs -> coach whisper (interruptible:false)
 *   -> Dana leaves -> recap with receipt code -> /r/<code> (200) -> conference closed.
 *
 * Usage: pnpm simulate [--caller +15551234567]   (+62... caller => id-ID)
 * Uses Anthropic for the mock if ANTHROPIC_API_KEY is set, otherwise the scripted fallback.
 */
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { budgetFromEnv, DailyBudget } from "../src/guard/budget.js";
import { DayCounters } from "../src/guard/counters.js";
import { ReceiptStore } from "../src/receipt/store.js";
import { buildServer } from "../src/server.js";
import type { ConferenceApi } from "../src/twilio/orchestrator.js";

if (process.argv.includes("--replay")) {
  // Offline coach replay: no server, no Twilio (see scripts/coach-replay.ts).
  const { runReplay } = await import("./coach-replay.js");
  process.exit(await runReplay(process.argv));
}

process.env.SKIP_SIGNATURE = "1";
delete process.env.PUBLIC_HOST; // TwiML URLs must point at this local server
process.env.TWIML_APP_MOCK_SID ??= "APmock000000000000000000000000000";
process.env.TWIML_APP_COACH_SID ??= "APcoach00000000000000000000000000";

const argIndex = process.argv.indexOf("--caller");
const caller = argIndex > 0 ? (process.argv[argIndex + 1] ?? "+15551234567") : "+15551234567";

let legCounter = 0;
const created: Array<{ to: string; coaching?: boolean }> = [];
const fakeApi: ConferenceApi = {
  conferences: () => ({
    participants: {
      create: async (opts) => {
        created.push({ to: opts.to, ...(opts.coaching ? { coaching: true } : {}) });
        legCounter += 1;
        return { callSid: `CAsimleg${legCounter}` };
      },
    },
    update: async () => {
      conferenceClosed = true;
      return {};
    },
  }),
  calls: () => ({ update: async () => ({}) }),
};

// Receipts of the simulated call go to a temp dir (removed at the end), not ./data.
const receiptTmp = await mkdtemp(path.join(tmpdir(), "second-ear-sim-receipts-"));
let conferenceClosed = false;
const { server, recaps, recap } = buildServer({
  receipts: new ReceiptStore(receiptTmp),
  // Simulated calls must not count against the real daily budget file.
  budget: new DailyBudget(path.join(receiptTmp, "budget.json"), budgetFromEnv()),
  // ...nor against the real call limiter counters (memory only).
  limitCounters: new DayCounters(),
  api: () => fakeApi,
  limits: { maxCallMinutes: 6, maxCallsPerDay: 50, maxTotalCallsPerDay: 50, maxConcurrent: 5, disabled: false },
  killSwitch: () => false,
});
await new Promise<void>((resolve) => server.listen(0, resolve));
const port = (server.address() as AddressInfo).port;
const base = `http://localhost:${port}`;

async function post(path: string, form: Record<string, string>): Promise<string> {
  const res = await fetch(`${base}${path}`, { method: "POST", body: new URLSearchParams(form) });
  return res.text();
}

type Msg = Record<string, unknown>;

/** The relay URL from TwiML (with its session token), pointed at the local ws:// server. */
function relayUrlFrom(twiml: string): string {
  const url = /<ConversationRelay url="([^"]+)"/.exec(twiml)?.[1];
  if (!url) throw new Error(`no ConversationRelay url in TwiML: ${twiml}`);
  return url.replaceAll("&amp;", "&").replace(/^wss:/, "ws:");
}

async function waitFor(pred: () => boolean, ms: number, what: string): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Open a relay socket, send `setup`, and collect server messages. */
async function relay(url: string, sessionId: string, callSid: string): Promise<{ ws: WebSocket; next: (pred: (m: Msg) => boolean, ms: number) => Promise<Msg> }> {
  const path = new URL(url).pathname;
  const ws = new WebSocket(url);
  const inbox: Msg[] = [];
  const waiters: Array<() => void> = [];
  ws.on("message", (raw) => {
    inbox.push(JSON.parse(raw.toString()) as Msg);
    waiters.splice(0).forEach((w) => w());
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  ws.send(JSON.stringify({ type: "setup", callSid, from: caller, customParameters: { sessionId } }));
  const next = (pred: (m: Msg) => boolean, ms: number): Promise<Msg> =>
    new Promise((resolve, reject) => {
      // A timed-out wait must not consume a later message meant for the next waiter.
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        reject(new Error(`timeout waiting on ${path}`));
      }, ms);
      const check = (): void => {
        if (timedOut) return;
        const idx = inbox.findIndex(pred);
        if (idx >= 0) {
          clearTimeout(timer);
          resolve(inbox.splice(idx, 1)[0]!);
        } else waiters.push(check);
      };
      check();
    });
  return { ws, next };
}

function step(label: string, detail: string): void {
  console.log(`\n== ${label}\n   ${detail}`);
}

const userCallSid = "CAsimuser0000000000000000000000001";
const inbound = await post("/twiml/inbound", { CallSid: userCallSid, From: caller, To: "+16672131860" });
const sessionId = /name="sessionId" value="([a-f0-9]+)"/.exec(inbound)?.[1];
const language = /language="([a-zA-Z-]+)"/.exec(inbound)?.[1];
if (!sessionId) throw new Error(`inbound TwiML has no sessionId: ${inbound}`);
step("1. /twiml/inbound", `session=${sessionId} language=${language} action=${/action="([^"]+)"/.exec(inbound)?.[1]}`);

const intake = await relay(relayUrlFrom(inbound), sessionId, userCallSid);
intake.ws.send(JSON.stringify({ type: "prompt", voicePrompt: language === "id-ID" ? "Saya mau batal keanggotaan dan minta nomor konfirmasi." : "I want to cancel my membership and get a confirmation number.", last: true }));
const end = await intake.next((m) => m.type === "end", 5_000);
step("2. intake relay -> end", `handoffData=${String(end.handoffData)}`);
intake.ws.close();

const after = await post(`/twiml/after-intake?sessionId=${sessionId}`, {
  CallSid: userCallSid,
  From: caller,
  CallStatus: "in-progress",
  SessionStatus: "ended",
  HandoffData: String(end.handoffData),
});
step("3. /twiml/after-intake", (/<Dial[\s\S]*<\/Dial>/.exec(after)?.[0] ?? after).slice(0, 220));

await post("/status/conference", {
  StatusCallbackEvent: "participant-join",
  FriendlyName: `se-${sessionId}`,
  ConferenceSid: "CFsim000000000000000000000000001",
  CallSid: userCallSid,
  ParticipantLabel: "user",
});
// Status callbacks are acknowledged immediately; legs are dialed one role at a time (role lock),
// and the coach is only dialed after the opponent's TwiML App webhook claimed its leg.
await waitFor(() => created.length >= 1, 5_000, "opponent participants.create");
// TwiML App webhooks carry the App SID (the slot is claimed by role + ApplicationSid).
const mockTwiml = await post("/twiml/mock", { CallSid: "CAsimleg1", ApplicationSid: process.env.TWIML_APP_MOCK_SID ?? "" });
await waitFor(() => created.length >= 2, 5_000, "coach participants.create");
const coachTwimlXml = await post("/twiml/coach", { CallSid: "CAsimleg2", ApplicationSid: process.env.TWIML_APP_COACH_SID ?? "" });
step("4. participant-join(user) -> REST participants.create", JSON.stringify(created));
step("5. TwiML App legs", `mock: ${/<ConversationRelay[^>]*>/.exec(mockTwiml)?.[0]}\n   coach: ${/<ConversationRelay[^>]*>/.exec(coachTwimlXml)?.[0]}`);

const coach = await relay(relayUrlFrom(coachTwimlXml), sessionId, "CAsimleg2");
const mock = await relay(relayUrlFrom(mockTwiml), sessionId, "CAsimleg1");
// M3: Dana's greeting is not coached (no whisper before the conversation started).
const greetWhisper = await coach.next((m) => m.type === "text", 3_000).catch(() => undefined);
step("6. no coach whisper after Dana's greeting", greetWhisper ? `UNEXPECTED: ${JSON.stringify(greetWhisper)}` : "ok (silent)");

// The coach may stay silent on a Dana line (default silent, cooldown): let the caller speak up to
// three times until one arrives (each wait covers Dana's estimated speech time).
const callerLines =
  language === "id-ID"
    ? ["Halo, saya mau membatalkan keanggotaan gym saya.", "Saya tidak mau menjelaskan, saya mau batal hari ini.", "Tidak, terima kasih. Tolong batalkan sekarang."]
    : ["Hi, I'd like to cancel my gym membership.", "I'd rather not explain, I want to cancel today.", "No thanks. Please cancel it now."];
let dana: Msg = {};
let whisper: Msg | undefined;
for (const line of callerLines) {
  mock.ws.send(JSON.stringify({ type: "prompt", voicePrompt: line, last: true }));
  dana = await mock.next((m) => m.type === "text", 15_000);
  step("7. mock replies as Dana", JSON.stringify(dana));
  whisper = await coach.next((m) => m.type === "text", 12_000).catch(() => undefined);
  if (whisper) break;
  step("7b. no whisper for this line (policy skip)", "caller speaks again");
}
if (!whisper) throw new Error("no coach whisper after three Dana replies");
step("8. coach whisper (caller only)", JSON.stringify(whisper));

// M4: Dana's leg leaves -> the coach leg speaks the recap with the receipt code, then the
// conference is closed; the receipt page answers on /r/<code>.
await post("/status/conference", {
  StatusCallbackEvent: "participant-leave",
  FriendlyName: `se-${sessionId}`,
  ConferenceSid: "CFsim000000000000000000000000001",
  CallSid: "CAsimleg1",
  ParticipantLabel: "opponent",
});
await waitFor(() => recaps.has(sessionId), 5_000, "recap");
const result = recaps.get(sessionId)!;
const recapMsg = await coach.next((m) => m.type === "text" && m.token === result.text, 3_000).catch(() => undefined);
step("9. opponent left -> recap (caller only)", String(recapMsg?.token ?? "MISSING"));
await Promise.all(recap.pending);
const page = await fetch(`${base}/r/${result.code}`);
const wrong = await fetch(`${base}/r/ZZZZZZ`);
step("10. receipt page", `${base}/r/${result.code} -> ${page.status}; /r/ZZZZZZ -> ${wrong.status}`);
await waitFor(() => conferenceClosed, 30_000, "conference closed after the recap");
step("11. conference closed after the recap", "ok");

const ok =
  !greetWhisper &&
  typeof end.handoffData === "string" &&
  after.includes(`se-${sessionId}`) &&
  typeof dana.token === "string" &&
  whisper.interruptible === false &&
  created.some((c) => c.coaching) &&
  recapMsg?.interruptible === false &&
  page.status === 200 &&
  wrong.status === 404;
console.log(`\nRESULT: ${ok ? "PASS" : "FAIL"}`);

mock.ws.close();
coach.ws.close();
server.closeAllConnections();
server.close();
await rm(receiptTmp, { recursive: true, force: true });
process.exit(ok ? 0 : 1);
