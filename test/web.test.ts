import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DailyBudget, type BudgetConfig } from "../src/guard/budget.js";
import type { LimitsConfig } from "../src/guard/limits.js";
import { buildServer, type ServerDeps } from "../src/server.js";
import type { ConferenceApi } from "../src/twilio/orchestrator.js";
import {
  BrowserIdentities,
  parseBrowserLanguage,
  turnstileEnvWarning,
  turnstileRequired,
  type BrowserConfig,
} from "../src/web/browser.js";
import { formatPhone, landingCsp } from "../src/web/landing.js";

const BROWSER: BrowserConfig = {
  accountSid: `AC${"a".repeat(32)}`,
  apiKeySid: `SK${"b".repeat(32)}`,
  apiKeySecret: "test-secret-not-real",
  appSid: `AP${"c".repeat(32)}`,
};
// Per-IP daily token quota is raised here (all test requests come from 127.0.0.1); it has its own tests.
const LIMITS: LimitsConfig = {
  maxCallMinutes: 6,
  maxCallsPerDay: 3,
  maxTotalCallsPerDay: 25,
  maxConcurrent: 5,
  maxBrowserCallsPerDay: 2,
  maxBrowserTokensPerIpPerDay: 50,
  disabled: false,
};
const BUDGET: BudgetConfig = { dailyUsd: 2, ratePerMin: { pstn: 0.154, browser: 0.14 }, reserveMinutes: 3 };

const prevSkip = process.env.SKIP_SIGNATURE;
const prevNumber = process.env.TWILIO_NUMBER;
const dir = mkdtempSync(join(tmpdir(), "second-ear-web-"));
let fileCounter = 0;
const budgetAt = (file = join(dir, `b${(fileCounter += 1)}.json`), cfg = BUDGET): DailyBudget => new DailyBudget(file, cfg);

beforeAll(() => {
  process.env.SKIP_SIGNATURE = "1";
  process.env.TWILIO_NUMBER = "+16672131860";
  delete process.env.PUBLIC_HOST;
});
afterAll(() => {
  if (prevSkip === undefined) delete process.env.SKIP_SIGNATURE;
  else process.env.SKIP_SIGNATURE = prevSkip;
  if (prevNumber === undefined) delete process.env.TWILIO_NUMBER;
  else process.env.TWILIO_NUMBER = prevNumber;
  rmSync(dir, { recursive: true, force: true });
});

async function start(deps: ServerDeps = {}) {
  const built = buildServer({ limits: LIMITS, killSwitch: () => false, llm: undefined, coachLlm: null, receiptLlm: null, budget: budgetAt(), ...deps });
  await new Promise<void>((r) => built.server.listen(0, r));
  const base = `http://localhost:${(built.server.address() as AddressInfo).port}`;
  const token = (body: unknown = {}) =>
    fetch(`${base}/api/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const twiml = async (path: string, form: Record<string, string>) =>
    (await fetch(`${base}${path}`, { method: "POST", body: new URLSearchParams(form) })).text();
  return { ...built, base, token, twiml, close: () => built.server.close() };
}

interface VoiceJwt {
  iss: string;
  sub: string;
  iat: number;
  exp: number;
  grants: { identity: string; voice: { outgoing: { application_sid: string }; incoming?: unknown } };
}
const jwtPayload = (jwt: string): VoiceJwt => JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString("utf8")) as VoiceJwt;

describe("landing page", () => {
  it("GET / is 200 with a strict CSP (own scripts only), the number and the browser button", async () => {
    const s = await start({ browser: () => BROWSER });
    try {
      const res = await fetch(`${s.base}/`);
      expect(res.status).toBe(200);
      const csp = res.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).not.toContain("unsafe-eval");
      expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
      const html = await res.text();
      expect(html).toContain("+1 (667) 213-1860");
      expect(html).toContain('id="call-btn"');
      expect(html).toContain("Dana from FlexFit Retention");
      expect(html).not.toMatch(/<script>(?!<\/script>)/); // no inline script bodies
      expect(html).toContain('src="/static/twilio-voice.min.js"');
    } finally {
      s.close();
    }
  });

  it("hides the browser button when browser calling is not configured", async () => {
    const s = await start({ browser: () => undefined });
    try {
      const html = await (await fetch(`${s.base}/`)).text();
      expect(html).not.toContain('id="call-btn"');
      expect(html).not.toContain("twilio-voice.min.js");
      expect(html).toContain("Browser calling is not enabled");
    } finally {
      s.close();
    }
  });

  it("serves the Voice SDK bundle and app.js as JavaScript", async () => {
    const s = await start();
    try {
      for (const p of ["/static/twilio-voice.min.js", "/static/app.js"]) {
        const res = await fetch(`${s.base}${p}`);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain("javascript");
        expect((await res.text()).length).toBeGreaterThan(1000);
      }
    } finally {
      s.close();
    }
  });

  it("CSP allows Turnstile only when it is enabled; phone formatting", () => {
    expect(landingCsp(false)).not.toContain("challenges.cloudflare.com");
    expect(landingCsp(true)).toContain("frame-src https://challenges.cloudflare.com");
    expect(landingCsp(false)).toMatch(/media-src [^;]*https:\/\/sdk\.twilio\.com https:\/\/media\.twiliocdn\.com/);
    expect(landingCsp(false)).toMatch(/connect-src [^;]*wss:\/\/\*\.twilio\.com/);
    expect(formatPhone("+16672131860")).toBe("+1 (667) 213-1860");
    expect(formatPhone("+6281234567890")).toBe("+6281234567890");
  });
});

describe("GET /api/status", () => {
  it("returns only {open, browser}", async () => {
    const s = await start({ browser: () => BROWSER });
    try {
      const body = await (await fetch(`${s.base}/api/status`)).json();
      expect(body).toEqual({ open: true, browser: true });
    } finally {
      s.close();
    }
    const off = await start({ browser: () => undefined });
    try {
      expect(await (await fetch(`${off.base}/api/status`)).json()).toEqual({ open: true, browser: false });
    } finally {
      off.close();
    }
  });

  it("is closed when the kill switch or the balance watch trips", async () => {
    const s = await start({ browser: () => BROWSER, balanceLow: () => true });
    try {
      expect(await (await fetch(`${s.base}/api/status`)).json()).toEqual({ open: false, browser: false });
      expect((await s.token()).status).toBe(503);
    } finally {
      s.close();
    }
  });
});

describe("POST /api/token", () => {
  it("is 503 when the browser env is missing", async () => {
    const s = await start({ browser: () => undefined });
    try {
      const res = await s.token({ lang: "en-US" });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: "disabled" });
    } finally {
      s.close();
    }
  });

  it("mints a ≤10-min Voice token for the browser TwiML App, outgoing only, random identity", async () => {
    const s = await start({ browser: () => BROWSER });
    try {
      const res = await s.token({ lang: "en-US" });
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const body = (await res.json()) as { token: string; ttl: number };
      expect(body.ttl).toBeLessThanOrEqual(600);
      const p = jwtPayload(body.token);
      expect(p.exp - p.iat).toBeLessThanOrEqual(600);
      expect(p.iss).toBe(BROWSER.apiKeySid);
      expect(p.sub).toBe(BROWSER.accountSid);
      expect(p.grants.identity).toMatch(/^browser-[a-f0-9]{16}$/);
      expect(p.grants.voice.outgoing.application_sid).toBe(BROWSER.appSid);
      // incomingAllow=false: the SDK omits `incoming` entirely (no incoming calls to this identity).
      expect(p.grants.voice.incoming).toBeUndefined();
      const second = jwtPayload(((await (await s.token()).json()) as { token: string }).token);
      expect(second.grants.identity).not.toBe(p.grants.identity);
    } finally {
      s.close();
    }
  });

  it("validates lang: only en-US / id-ID (absent = en-US)", async () => {
    expect(parseBrowserLanguage(undefined)).toBe("en-US");
    expect(parseBrowserLanguage("id-ID")).toBe("id-ID");
    expect(parseBrowserLanguage("fr-FR")).toBeUndefined();
    expect(parseBrowserLanguage(["en-US"])).toBeUndefined();
    const s = await start({ browser: () => BROWSER });
    try {
      expect((await s.token({ lang: "de-DE" })).status).toBe(400);
      expect((await s.token({ lang: "<script>" })).status).toBe(400);
      expect((await s.token({ lang: "id-ID" })).status).toBe(200);
    } finally {
      s.close();
    }
  });

  it("is 429 with a polite message when today's browser quota is used up", async () => {
    const s = await start({ browser: () => BROWSER });
    try {
      for (let i = 0; i < 2; i += 1) {
        const { token } = (await (await s.token()).json()) as { token: string };
        const identity = jwtPayload(token).grants.identity as string;
        const xml = await s.twiml("/twiml/browser", { CallSid: `CAb${i}`, From: `client:${identity}`, ApplicationSid: BROWSER.appSid });
        expect(xml).toContain("<ConversationRelay");
      }
      const res = await s.token();
      expect(res.status).toBe(429);
      expect(await res.json()).toMatchObject({ error: "browser-limit", message: expect.stringContaining("browser demo calls are used up") });
      expect(await (await fetch(`${s.base}/api/status`)).json()).toEqual({ open: true, browser: false });
    } finally {
      s.close();
    }
  });

  it("is rate limited per IP (X-Real-IP only from a trusted proxy)", async () => {
    const s = await start({ browser: () => BROWSER });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 6; i += 1) codes.push((await s.token()).status);
      expect(codes).toEqual([200, 200, 200, 200, 200, 429]);
    } finally {
      s.close();
    }
  });

  it("requires a valid Turnstile response when Turnstile is configured", async () => {
    const seen: string[] = [];
    const s = await start({
      browser: () => BROWSER,
      turnstile: { siteKey: "0x4AAAA-site", verify: async (t) => (seen.push(t), t === "good") },
    });
    try {
      expect((await s.token({})).status).toBe(403);
      expect((await s.token({ turnstile: "bad" })).status).toBe(403);
      expect((await s.token({ turnstile: "good" })).status).toBe(200);
      expect(seen).toEqual(["bad", "good"]);
      const page = await fetch(`${s.base}/`);
      expect(page.headers.get("content-security-policy")).toContain("https://challenges.cloudflare.com");
      expect(await page.text()).toContain('data-sitekey="0x4AAAA-site"');
    } finally {
      s.close();
    }
  });
});

describe("POST /api/token hardening", () => {
  const tokenFrom = (base: string, ip: string) =>
    fetch(`${base}/api/token`, { method: "POST", headers: { "content-type": "application/json", "x-real-ip": ip }, body: "{}" });

  it("allows BROWSER_TOKENS_PER_IP_PER_DAY per IP and per IPv6 /64, then 429", async () => {
    const s = await start({ browser: () => BROWSER, limits: { ...LIMITS, maxBrowserTokensPerIpPerDay: 2 } });
    try {
      expect((await tokenFrom(s.base, "2001:db8:aa:bb::1")).status).toBe(200);
      expect((await tokenFrom(s.base, "2001:db8:aa:bb::2")).status).toBe(200);
      const third = await tokenFrom(s.base, "2001:db8:aa:bb:ffff::3"); // same /64, new address
      expect(third.status).toBe(429);
      expect(await third.json()).toMatchObject({ error: "ip-daily-limit", message: expect.stringContaining("from your network are used up") });
      expect((await tokenFrom(s.base, "2001:db8:aa:bc::1")).status).toBe(200); // another /64
      expect((await tokenFrom(s.base, "198.51.100.4")).status).toBe(200);
      expect((await tokenFrom(s.base, "198.51.100.4")).status).toBe(200);
      expect((await tokenFrom(s.base, "198.51.100.4")).status).toBe(429);
      expect((await tokenFrom(s.base, "198.51.100.5")).status).toBe(200);
    } finally {
      s.close();
    }
  });

  it("refused (bad lang, captcha) requests do not use the daily IP quota", async () => {
    const s = await start({ browser: () => BROWSER, limits: { ...LIMITS, maxBrowserTokensPerIpPerDay: 1 } });
    try {
      const bad = await fetch(`${s.base}/api/token`, { method: "POST", headers: { "content-type": "application/json", "x-real-ip": "192.0.2.9" }, body: '{"lang":"fr"}' });
      expect(bad.status).toBe(400);
      expect((await tokenFrom(s.base, "192.0.2.9")).status).toBe(200);
      expect((await tokenFrom(s.base, "192.0.2.9")).status).toBe(429);
    } finally {
      s.close();
    }
  });

  it("malformed JSON is a JSON 400, never cached; /api and /static 404s are no-store", async () => {
    const s = await start({ browser: () => BROWSER });
    try {
      const res = await fetch(`${s.base}/api/token`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"lang":' });
      expect(res.status).toBe(400);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toMatchObject({ error: "bad-json", message: expect.stringContaining("not valid JSON") });
      const big = await fetch(`${s.base}/api/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ lang: "x".repeat(8000) }) });
      expect(big.status).toBe(413);
      expect(await big.json()).toMatchObject({ error: "too-large" });
      const missingStatic = await fetch(`${s.base}/static/nope.js`);
      expect(missingStatic.status).toBe(404);
      expect(missingStatic.headers.get("cache-control")).toBe("no-store");
      const missingApi = await fetch(`${s.base}/api/nope`);
      expect(missingApi.status).toBe(404);
      expect(missingApi.headers.get("cache-control")).toBe("no-store");
      expect((await fetch(`${s.base}/api/status`)).headers.get("cache-control")).toBe("no-store");
    } finally {
      s.close();
    }
  });
});

describe("Turnstile policy", () => {
  it("is required in production unless ALLOW_BROWSER_WITHOUT_TURNSTILE=1; warns on half-set env", () => {
    expect(turnstileRequired({ NODE_ENV: "production" })).toBe(true);
    expect(turnstileRequired({ NODE_ENV: "production", ALLOW_BROWSER_WITHOUT_TURNSTILE: "1" })).toBe(false);
    expect(turnstileRequired({})).toBe(false);
    expect(turnstileEnvWarning({ TURNSTILE_SITE_KEY: "0x4AAA" })).toMatch(/TURNSTILE_SECRET missing/);
    expect(turnstileEnvWarning({ TURNSTILE_SECRET: "s" })).toMatch(/TURNSTILE_SITE_KEY missing/);
    expect(turnstileEnvWarning({ TURNSTILE_SITE_KEY: "a", TURNSTILE_SECRET: "b" })).toBeUndefined();
    expect(turnstileEnvWarning({})).toBeUndefined();
  });

  it("without Turnstile where it is required, browser calling is off everywhere (token, status, page, webhook)", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const s = await start({ browser: () => BROWSER, requireTurnstile: true });
    try {
      expect(err.mock.calls.flat().join(" ")).toMatch(/browser calling is DISABLED: NODE_ENV=production requires Turnstile/);
      const res = await s.token({ lang: "en-US" });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: "disabled" });
      expect(await (await fetch(`${s.base}/api/status`)).json()).toEqual({ open: true, browser: false });
      expect(await (await fetch(`${s.base}/`)).text()).not.toContain('id="call-btn"');
      expect(await s.twiml("/twiml/browser", { From: "client:browser-0123456789abcdef", ApplicationSid: BROWSER.appSid })).toMatch(/Second Ear is paused/);
    } finally {
      s.close();
      err.mockRestore();
    }
  });

  it("works when Turnstile is configured, or with the explicit override", async () => {
    const withCaptcha = await start({ browser: () => BROWSER, requireTurnstile: true, turnstile: { siteKey: "0x4AAAA-site", verify: async () => true } });
    try {
      expect((await withCaptcha.token({ turnstile: "ok" })).status).toBe(200);
    } finally {
      withCaptcha.close();
    }
    // requireTurnstile=false is what ALLOW_BROWSER_WITHOUT_TURNSTILE=1 resolves to.
    const overridden = await start({ browser: () => BROWSER, requireTurnstile: false });
    try {
      expect((await overridden.token()).status).toBe(200);
    } finally {
      overridden.close();
    }
  });
});

describe("browser sub-budget", () => {
  it("browser calls stop at BROWSER_BUDGET_USD while the phone line stays open", async () => {
    const budget = budgetAt(undefined, { ...BUDGET, browserUsd: 0.5 });
    await budget.record("browser", 2 * 60_000); // 0.28 of 0.5; a new browser call reserves 0.42
    const s = await start({ browser: () => BROWSER, budget });
    try {
      const res = await s.token();
      expect(res.status).toBe(429);
      expect(await res.json()).toMatchObject({ error: "browser-limit" });
      expect(await (await fetch(`${s.base}/api/status`)).json()).toEqual({ open: true, browser: false });
      expect(await (await fetch(`${s.base}/`)).text()).toContain('id="capacity"');
      expect(await s.twiml("/twiml/inbound", { CallSid: "CApstn", From: "+15550199" })).toContain("<ConversationRelay");
    } finally {
      s.close();
    }
  });
});

describe("intake backstop", () => {
  const fakeApi = (hungUp: string[]): ConferenceApi =>
    ({
      conferences: () => ({ participants: { create: async () => ({ callSid: "CAx" }) }, update: async () => ({}) }),
      calls: (sid: string) => ({
        update: async () => {
          hungUp.push(sid);
          return {};
        },
      }),
    }) as ConferenceApi;

  it("hangs up (REST) and ends a call that never reached the conference, charging its real duration", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const hungUp: string[] = [];
    const budget = budgetAt();
    const s = await start({ api: () => fakeApi(hungUp), intakeMaxMs: 80, budget });
    try {
      await s.twiml("/twiml/inbound", { CallSid: "CAslow", From: "+15550123" });
      await s.twiml("/twiml/inbound", { CallSid: "CAlive", From: "+15550124" });
      s.store.byCallSid("CAlive")!.status = "live"; // reached the conference in time
      await s.twiml("/twiml/inbound", { CallSid: "CAgone", From: "+15550125" });
      await s.twiml("/status/call", { CallSid: "CAgone", CallStatus: "completed" }); // hung up during intake
      await new Promise((r) => setTimeout(r, 200));
      expect(hungUp).toEqual(["CAslow"]);
      expect(s.store.byCallSid("CAslow")?.status).toBe("ended");
      expect(s.store.byCallSid("CAlive")?.status).toBe("live");
      // CAslow + CAgone: one started minute each at the PSTN rate.
      expect(budget.spentToday()).toBeCloseTo(0.308);
    } finally {
      s.close();
      warn.mockRestore();
    }
  });

  it("shutdown records running sessions (estimated until now) and flushes the budget", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const file = join(dir, "shutdown.json");
    const s = await start({ budget: budgetAt(file) });
    try {
      await s.twiml("/twiml/inbound", { CallSid: "CArun", From: "+15550126" });
      const session = s.store.byCallSid("CArun")!;
      session.status = "live";
      session.createdAt -= 150_000; // running 2.5 min -> 3 started minutes
      await s.shutdown();
      expect(session.status).toBe("ended");
      expect(budgetAt(file).spentToday()).toBeCloseTo(3 * 0.154);
    } finally {
      s.close();
      warn.mockRestore();
    }
  });
});

describe("POST /twiml/browser", () => {
  it("accepts an issued identity once, in the language chosen at token time, as a browser-channel demo session", async () => {
    const s = await start({ browser: () => BROWSER });
    try {
      const { token } = (await (await s.token({ lang: "id-ID" })).json()) as { token: string };
      const identity = jwtPayload(token).grants.identity as string;
      const form = { CallSid: "CAweb1", From: `client:${identity}`, ApplicationSid: BROWSER.appSid, lang: "en-US" };
      const xml = await s.twiml("/twiml/browser", form);
      expect(xml).toContain('language="id-ID"');
      const session = s.store.byCallSid("CAweb1");
      expect(session).toMatchObject({ channel: "browser", mode: "demo", callerNumber: `client:${identity}` });
      // Reuse of the same identity (second call with one token) is refused.
      expect(await s.twiml("/twiml/browser", { ...form, CallSid: "CAweb2" })).toMatch(/<Say[^>]*>This browser call link has expired.*<Hangup\/>/);
    } finally {
      s.close();
    }
  });

  it("refuses unknown identities, other TwiML Apps and non-client callers", async () => {
    const s = await start({ browser: () => BROWSER });
    try {
      expect(await s.twiml("/twiml/browser", { From: "client:browser-0123456789abcdef", ApplicationSid: BROWSER.appSid })).toContain("expired");
      const { token } = (await (await s.token()).json()) as { token: string };
      const identity = jwtPayload(token).grants.identity as string;
      expect(await s.twiml("/twiml/browser", { From: `client:${identity}`, ApplicationSid: `AP${"d".repeat(32)}` })).toBe(
        '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>',
      );
      expect(await s.twiml("/twiml/browser", { From: "+15550001", ApplicationSid: BROWSER.appSid })).toContain("<Hangup/>");
      expect(s.store.all()).toHaveLength(0);
    } finally {
      s.close();
    }
  });

  it("refuses when browser calling is not configured", async () => {
    const s = await start({ browser: () => undefined });
    try {
      expect(await s.twiml("/twiml/browser", { From: "client:browser-0123456789abcdef", ApplicationSid: BROWSER.appSid })).toMatch(/Second Ear is paused/);
    } finally {
      s.close();
    }
  });

  it("identities expire with the token", () => {
    let now = 0;
    const ids = new BrowserIdentities(600_000, () => now);
    const id = ids.issue("en-US");
    now = 600_001;
    expect(ids.consume(`client:${id}`)).toBeUndefined();
  });

  it("caps unused identities (oldest dropped first) and prunes expired ones", () => {
    let now = 0;
    const ids = new BrowserIdentities(1000, () => now, 3);
    const issued = [ids.issue("en-US"), ids.issue("en-US"), ids.issue("id-ID"), ids.issue("en-US")];
    expect(ids.size).toBe(3);
    expect(ids.consume(`client:${issued[0]}`)).toBeUndefined(); // evicted
    expect(ids.consume(`client:${issued[2]}`)).toBe("id-ID");
    now = 2000;
    ids.issue("en-US"); // prunes the two expired ones
    expect(ids.size).toBe(1);
  });
});

describe("daily cost budget over HTTP", () => {
  it("records ended sessions, persists across a restart and then refuses new calls politely", async () => {
    const file = join(dir, "persist.json");
    const tight: BudgetConfig = { ...BUDGET, dailyUsd: 1 };
    const s = await start({ browser: () => BROWSER, budget: budgetAt(file, tight) });
    try {
      expect(await s.twiml("/twiml/inbound", { CallSid: "CAcost", From: "+15550111" })).toContain("<ConversationRelay");
      const session = s.store.byCallSid("CAcost")!;
      session.createdAt -= 5 * 60_000; // ran 5 minutes -> 5 × 0.154 = 0.77
      await s.twiml("/status/call", { CallSid: "CAcost", CallStatus: "completed" });
      await new Promise((r) => setTimeout(r, 50)); // atomic write settles
    } finally {
      s.close();
    }

    // Restart: a fresh server + budget on the same file still sees ~$0.77 of $1 spent.
    const again = await start({ browser: () => BROWSER, budget: budgetAt(file, tight) });
    try {
      expect(await (await fetch(`${again.base}/api/status`)).json()).toEqual({ open: false, browser: false });
      expect(await again.twiml("/twiml/inbound", { CallSid: "CAnext", From: "+15550112" })).toMatch(/<Say[^>]*>Demo capacity is reached for today.*<Hangup\/>/);
      expect(await again.twiml("/twiml/inbound", { CallSid: "CAid", From: "+6281234567890" })).toMatch(/Kapasitas demo hari ini sudah penuh/);
      const res = await again.token();
      expect(res.status).toBe(429);
      expect(await res.json()).toMatchObject({ error: "budget", message: "Demo capacity reached for today. Please come back tomorrow." });
    } finally {
      again.close();
    }
  });
});
