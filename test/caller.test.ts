import { describe, expect, it } from "vitest";
import { CALL_ME_MARKER, resolveCallerContext } from "../src/session/caller.js";

const TWILIO = "+16672131860";
const HP = "+6281234567890";
const marker = { direction: CALL_ME_MARKER };

describe("resolveCallerContext", () => {
  it("inbound call: identity is From, language from caller ID", () => {
    expect(resolveCallerContext({ Direction: "inbound", From: HP, To: TWILIO }, {})).toEqual({
      caller: HP,
      language: "id-ID",
      outbound: false,
    });
    expect(resolveCallerContext({ From: "+15550001234", To: TWILIO }, {}).language).toBe("en-US");
  });

  it("call-me outbound: identity is To and ?lang wins", () => {
    const body = { Direction: "outbound-api", From: TWILIO, To: HP };
    expect(resolveCallerContext(body, { ...marker, lang: "id-ID" })).toEqual({ caller: HP, language: "id-ID", outbound: true });
    expect(resolveCallerContext(body, { ...marker, lang: "en-US" }, "id-ID").language).toBe("en-US");
  });

  it("call-me outbound: invalid or missing ?lang falls back to FORCE_LANGUAGE / caller ID of To", () => {
    const body = { Direction: "outbound-api", From: TWILIO, To: HP };
    expect(resolveCallerContext(body, { ...marker, lang: "fr-FR" }).language).toBe("id-ID");
    expect(resolveCallerContext(body, marker, "en-US").language).toBe("en-US");
  });

  it("public inbound call cannot force identity or language via the query", () => {
    const ctx = resolveCallerContext({ Direction: "inbound", From: "+15550001234", To: TWILIO }, { ...marker, lang: "id-ID" });
    expect(ctx).toEqual({ caller: "+15550001234", language: "en-US", outbound: false });
  });

  it("needs both Direction=outbound-api and the query marker", () => {
    const body = { Direction: "outbound-api", From: TWILIO, To: HP };
    expect(resolveCallerContext(body, { lang: "id-ID" })).toEqual({ caller: TWILIO, language: "en-US", outbound: false });
    expect(resolveCallerContext(body, { direction: "other", lang: "id-ID" }).outbound).toBe(false);
    expect(resolveCallerContext({ Direction: "outbound-dial", From: TWILIO, To: HP }, marker).outbound).toBe(false);
  });

  it("missing numbers become 'unknown' (shared anonymous quota)", () => {
    expect(resolveCallerContext({}, {}).caller).toBe("unknown");
    expect(resolveCallerContext({ Direction: "outbound-api" }, marker).caller).toBe("unknown");
  });
});
