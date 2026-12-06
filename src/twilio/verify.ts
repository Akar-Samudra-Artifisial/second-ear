import type { IncomingMessage } from "node:http";
import type { NextFunction, Request, Response } from "express";
import twilio from "twilio";
import { optionalEnv, resolveHost } from "../config.js";

/**
 * SKIP_SIGNATURE=1 disables Twilio signature checks for local curl/simulate ONLY.
 * Read at call time (tests toggle it) and always ignored when NODE_ENV=production.
 */
export function signatureCheckDisabled(source: NodeJS.ProcessEnv = process.env): boolean {
  return source.SKIP_SIGNATURE === "1" && source.NODE_ENV !== "production";
}

/** Loud startup line describing the signature mode. */
export function signatureModeWarning(source: NodeJS.ProcessEnv = process.env): string | undefined {
  if (source.SKIP_SIGNATURE !== "1") return undefined;
  if (source.NODE_ENV === "production") return "!!! SKIP_SIGNATURE=1 is IGNORED because NODE_ENV=production; signatures are enforced.";
  return "!!! WARNING: SKIP_SIGNATURE=1 — Twilio signature checks are OFF. Local testing only; never expose this server publicly. !!!";
}

/** Validate X-Twilio-Signature against the public https URL Twilio called. */
export function verifyTwilio(req: Request, res: Response, next: NextFunction): void {
  if (signatureCheckDisabled()) return next();
  const authToken = optionalEnv("TWILIO_AUTH_TOKEN");
  if (!authToken) {
    res.status(500).send("TWILIO_AUTH_TOKEN required for signature validation");
    return;
  }
  const url = `https://${resolveHost(req.get("host"))}${req.originalUrl}`;
  const signature = req.get("X-Twilio-Signature") ?? "";
  if (!twilio.validateRequest(authToken, signature, url, req.body ?? {})) {
    console.warn(`[sig] invalid signature for ${req.path}`);
    res.status(403).send("Invalid Twilio signature");
    return;
  }
  next();
}

export type WsSignatureResult = "valid" | "invalid" | "absent";

/**
 * Validate X-Twilio-Signature on a ConversationRelay WebSocket handshake, if present.
 * Assumption (unverified on a real call): Twilio signs the handshake over the full URL with no
 * body params; both wss:// and https:// forms are accepted.
 */
export function checkWsSignature(req: IncomingMessage): WsSignatureResult {
  const header = req.headers["x-twilio-signature"];
  const signature = Array.isArray(header) ? header[0] : header;
  if (!signature) return "absent";
  const authToken = optionalEnv("TWILIO_AUTH_TOKEN");
  if (!authToken) return "invalid";
  const host = resolveHost(typeof req.headers.host === "string" ? req.headers.host : undefined);
  const path = req.url ?? "/";
  const ok = ["wss", "https"].some((scheme) => twilio.validateRequest(authToken, signature, `${scheme}://${host}${path}`, {}));
  return ok ? "valid" : "invalid";
}
