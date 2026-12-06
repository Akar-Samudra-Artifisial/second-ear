import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../src/server.js";
import { WebSocket } from "ws";
import { coachTwiml, mockOpponentTwiml, realOpponentTwiml } from "../src/twilio/twiml.js";
import { signatureCheckDisabled } from "../src/twilio/verify.js";

describe("TwiML builders", () => {
  it("coach relay is non-interruptible and carries the session id", () => {
    const xml = coachTwiml({ host: "h.example", sessionId: "a1b2c3d4e5f6", relayToken: "t0k", language: "en-US", greeting: "Coach here.", voice: {} });
    expect(xml).toContain('url="wss://h.example/relay/coach?session=a1b2c3d4e5f6&amp;token=t0k"');
    expect(xml).toContain('interruptible="none"');
    expect(xml).toContain('<Parameter name="sessionId" value="a1b2c3d4e5f6"/>');
  });

  it("mock relay uses the session language and its own voice", () => {
    const xml = mockOpponentTwiml({
      host: "h.example",
      sessionId: "a1b2c3d4e5f6",
      relayToken: "t0k",
      language: "id-ID",
      greeting: "Halo",
      voice: { ttsProvider: "Amazon", voice: "Joanna-Neural" },
    });
    expect(xml).toContain('url="wss://h.example/relay/mock?session=a1b2c3d4e5f6');
    expect(xml).toContain('language="id-ID"');
    expect(xml).toContain('voice="Joanna-Neural"');
  });

  it("real-mode counterpart always hears the disclosure before joining", () => {
    const xml = realOpponentTwiml({ host: "h", conferenceName: "se-x", language: "en-US", disclosure: "This call includes an AI assistant.", timeLimitSec: 360 });
    expect(xml.indexOf("<Say")).toBeLessThan(xml.indexOf("<Dial"));
    expect(xml).toContain("This call includes an AI assistant.");
  });
});

describe("HTTP routes", () => {
  const prev = process.env.SKIP_SIGNATURE;
  let base = "";
  let close: () => void = () => undefined;

  beforeAll(async () => {
    process.env.SKIP_SIGNATURE = "1";
    delete process.env.PUBLIC_HOST;
    delete process.env.FORCE_LANGUAGE;
    const { server } = buildServer({
      limits: { maxCallMinutes: 6, maxCallsPerDay: 1, maxTotalCallsPerDay: 25, maxConcurrent: 5, disabled: false },
      killSwitch: () => false,
      llm: undefined,
    });
    await new Promise<void>((r) => server.listen(0, r));
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
    close = () => server.close();
  });

  afterAll(() => {
    close();
    if (prev === undefined) delete process.env.SKIP_SIGNATURE;
    else process.env.SKIP_SIGNATURE = prev;
  });

  const post = async (path: string, form: Record<string, string>) =>
    (await fetch(`${base}${path}`, { method: "POST", body: new URLSearchParams(form) })).text();

  it("inbound -> intake relay with action; after-intake -> per-session conference; limit -> Say+Hangup", async () => {
    const inbound = await post("/twiml/inbound", { CallSid: "CA1", From: "+15550009" });
    expect(inbound).toMatch(/<Connect action="https:\/\/localhost:\d+\/twiml\/after-intake\?sessionId=[a-f0-9]{12}"/);
    expect(inbound).toMatch(/<ConversationRelay url="wss:\/\/localhost:\d+\/relay\/intake\?session=[a-f0-9]{12}&amp;token=[a-f0-9]{32}"/);
    expect(inbound).toContain('language="en-US"');
    const id = /value="([a-f0-9]{12})"/.exec(inbound)?.[1];

    const after = await post("/twiml/after-intake", {
      CallSid: "CA1",
      CallStatus: "in-progress",
      HandoffData: JSON.stringify({ sessionId: id, mode: "demo", goal: "cancel" }),
    });
    expect(after).toMatch(new RegExp(`<Dial timeLimit="360"><Conference participantLabel="user"[^>]*>se-${id}</Conference></Dial>`));
    expect(after).toContain('endConferenceOnExit="false"');

    const second = await post("/twiml/inbound", { CallSid: "CA2", From: "+15550009" });
    expect(second).toMatch(/<Say[^>]*>You have reached today's practice call limit.*<\/Say><Hangup\/>/);
  });

  it("+62 caller gets an id-ID intake", async () => {
    const inbound = await post("/twiml/inbound", { CallSid: "CA3", From: "+6281234567890" });
    expect(inbound).toContain('language="id-ID"');
    expect(inbound).toContain("Halo, ini Second Ear");
  });
});

describe("kill switch", () => {
  it("is read per request: flipping it on rejects the next call with Say + Hangup", async () => {
    process.env.SKIP_SIGNATURE = "1";
    let killed = false;
    const { server } = buildServer({
      limits: { maxCallMinutes: 6, maxCallsPerDay: 3, maxTotalCallsPerDay: 25, maxConcurrent: 5, disabled: false },
      killSwitch: () => killed,
      llm: undefined,
    });
    await new Promise<void>((r) => server.listen(0, r));
    const port = (server.address() as AddressInfo).port;
    const call = async () =>
      (await fetch(`http://localhost:${port}/twiml/inbound`, { method: "POST", body: new URLSearchParams({ From: "+15550010" }) })).text();
    expect(await call()).toContain("<ConversationRelay");
    killed = true;
    const xml = await call();
    server.close();
    expect(xml).toMatch(/<Say[^>]*>Second Ear is paused.*<\/Say><Hangup\/>/);
  });
});

describe("concurrency limit over HTTP", () => {
  it("a third simultaneous caller hears the busy message", async () => {
    process.env.SKIP_SIGNATURE = "1";
    const { server } = buildServer({
      limits: { maxCallMinutes: 6, maxCallsPerDay: 3, maxTotalCallsPerDay: 25, maxConcurrent: 2, disabled: false },
      killSwitch: () => false,
      llm: undefined,
    });
    await new Promise<void>((r) => server.listen(0, r));
    const port = (server.address() as AddressInfo).port;
    const call = async (from: string) =>
      (await fetch(`http://localhost:${port}/twiml/inbound`, { method: "POST", body: new URLSearchParams({ From: from }) })).text();
    expect(await call("+15550021")).toContain("<ConversationRelay");
    expect(await call("+15550022")).toContain("<ConversationRelay");
    const third = await call("+15550023");
    server.close();
    expect(third).toMatch(/<Say[^>]*>All practice lines are busy.*<\/Say><Hangup\/>/);
  });

  it("a caller who hangs up before joining the conference frees the slot immediately", async () => {
    process.env.SKIP_SIGNATURE = "1";
    const { server, store } = buildServer({
      limits: { maxCallMinutes: 6, maxCallsPerDay: 3, maxTotalCallsPerDay: 25, maxConcurrent: 1, disabled: false },
      killSwitch: () => false,
      llm: undefined,
    });
    await new Promise<void>((r) => server.listen(0, r));
    const port = (server.address() as AddressInfo).port;
    const post = async (path: string, form: Record<string, string>) =>
      (await fetch(`http://localhost:${port}${path}`, { method: "POST", body: new URLSearchParams(form) })).text();
    try {
      expect(await post("/twiml/inbound", { CallSid: "CAgone", From: "+15550041" })).toContain("<ConversationRelay");
      expect(await post("/twiml/inbound", { CallSid: "CAwait", From: "+15550042" })).toMatch(/All practice lines are busy/);
      await post("/status/call", { CallSid: "CAgone", CallStatus: "completed" });
      expect(store.byCallSid("CAgone")?.status).toBe("ended");
      expect(await post("/twiml/inbound", { CallSid: "CAnext", From: "+15550043" })).toContain("<ConversationRelay");
    } finally {
      server.close();
    }
  });
});

describe("relay WebSocket upgrade", () => {
  it("with signature checks on: rejects no-token / wrong-token / unknown path, accepts the session token", async () => {
    const prevSkip = process.env.SKIP_SIGNATURE;
    delete process.env.SKIP_SIGNATURE;
    const { server, store } = buildServer({ llm: undefined, killSwitch: () => false });
    await new Promise<void>((r) => server.listen(0, r));
    const port = (server.address() as AddressInfo).port;
    const s = store.create({ callerNumber: "+15550031", mode: "demo", playbookId: "cancel-subscription", language: "en-US" });

    const open = (path: string) =>
      new Promise<string>((resolve) => {
        const ws = new WebSocket(`ws://localhost:${port}${path}`);
        ws.once("open", () => {
          ws.close();
          resolve("open");
        });
        ws.once("unexpected-response", (_req, res) => resolve(String(res.statusCode)));
        ws.once("error", () => resolve("error"));
      });
    try {
      expect(await open("/relay/coach")).toBe("401");
      expect(await open(`/relay/coach?session=${s.id}&token=${"0".repeat(32)}`)).toBe("401");
      const token = store.issueRelayToken(s.id, "coach");
      expect(await open(`/relay/nope?session=${s.id}&token=${token}`)).toBe("error");
      expect(await open(`/relay/mock?session=${s.id}&token=${token}`)).toBe("401"); // wrong route
      expect(await open(`/relay/coach?session=${s.id}&token=${token}`)).toBe("open");
      expect(await open(`/relay/coach?session=${s.id}&token=${token}`)).toBe("401"); // single-use
      const fresh = store.issueRelayToken(s.id, "coach");
      store.end(s.id);
      expect(await open(`/relay/coach?session=${s.id}&token=${fresh}`)).toBe("401");
    } finally {
      server.close();
      if (prevSkip !== undefined) process.env.SKIP_SIGNATURE = prevSkip;
    }
  });
});

describe("signature skip guard", () => {
  it("SKIP_SIGNATURE is ignored in production", () => {
    expect(signatureCheckDisabled({ SKIP_SIGNATURE: "1" })).toBe(true);
    expect(signatureCheckDisabled({ SKIP_SIGNATURE: "1", NODE_ENV: "production" })).toBe(false);
    expect(signatureCheckDisabled({})).toBe(false);
  });
});
