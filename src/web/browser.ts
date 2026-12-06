import { randomBytes } from "node:crypto";
import twilio from "twilio";
import { optionalEnv } from "../config.js";
import { isLanguage, type Language } from "../session/types.js";

/** Access tokens (and the identity they carry) are valid this long. */
export const BROWSER_TOKEN_TTL_SEC = 600;

/** Everything the "Call from browser" button needs; missing any value turns the feature off. */
export interface BrowserConfig {
  accountSid: string;
  apiKeySid: string;
  apiKeySecret: string;
  /** TwiML App the browser dials (voice URL https://PUBLIC_HOST/twiml/browser). */
  appSid: string;
}

export function browserConfigFromEnv(): BrowserConfig | undefined {
  const accountSid = optionalEnv("TWILIO_ACCOUNT_SID");
  const apiKeySid = optionalEnv("TWILIO_API_KEY_SID");
  const apiKeySecret = optionalEnv("TWILIO_API_KEY_SECRET");
  const appSid = optionalEnv("TWIML_APP_BROWSER_SID");
  if (!accountSid || !apiKeySid || !apiKeySecret || !appSid) return undefined;
  return { accountSid, apiKeySid, apiKeySecret, appSid };
}

/**
 * Voice access token for one outgoing call through the browser TwiML App: no incoming calls,
 * TTL ≤ 10 minutes. Never log the returned JWT.
 */
export function mintVoiceToken(cfg: BrowserConfig, identity: string, ttlSec = BROWSER_TOKEN_TTL_SEC): string {
  const { AccessToken } = twilio.jwt;
  const token = new AccessToken(cfg.accountSid, cfg.apiKeySid, cfg.apiKeySecret, {
    identity,
    ttl: Math.min(ttlSec, BROWSER_TOKEN_TTL_SEC),
  });
  token.addGrant(new AccessToken.VoiceGrant({ outgoingApplicationSid: cfg.appSid, incomingAllow: false }));
  return token.toJwt();
}

/** Browser language from the client: only en-US / id-ID; absent -> en-US; anything else -> undefined (reject). */
export function parseBrowserLanguage(raw: unknown): Language | undefined {
  if (raw === undefined || raw === null || raw === "") return "en-US";
  return isLanguage(raw) ? raw : undefined;
}

interface IssuedIdentity {
  language: Language;
  expiresAt: number;
}

export const IDENTITY_PATTERN = /^browser-[a-f0-9]{16}$/;

/** At most this many unused identities are kept; beyond it the oldest is dropped. */
export const MAX_ISSUED_IDENTITIES = 500;

/**
 * Identities handed out with a token. The browser TwiML webhook only accepts an identity issued
 * here, once (one call per token), and takes the language chosen at issue time. Expired entries
 * are pruned and the map is capped at `maxSize` (oldest first).
 */
export class BrowserIdentities {
  private readonly issued = new Map<string, IssuedIdentity>();

  constructor(
    private readonly ttlMs = BROWSER_TOKEN_TTL_SEC * 1000,
    private readonly now: () => number = Date.now,
    private readonly maxSize = MAX_ISSUED_IDENTITIES,
  ) {}

  get size(): number {
    return this.issued.size;
  }

  issue(language: Language): string {
    this.prune();
    // Map keeps insertion order: the first key is the oldest identity.
    while (this.issued.size >= this.maxSize) {
      const oldest = this.issued.keys().next().value;
      if (oldest === undefined) break;
      this.issued.delete(oldest);
    }
    const identity = `browser-${randomBytes(8).toString("hex")}`;
    this.issued.set(identity, { language, expiresAt: this.now() + this.ttlMs });
    return identity;
  }

  /** `client:<identity>` or `<identity>` -> its language, consuming it; undefined if unknown/expired/used. */
  consume(caller: string | undefined): Language | undefined {
    const identity = (caller ?? "").trim().replace(/^client:/, "");
    if (!IDENTITY_PATTERN.test(identity)) return undefined;
    const entry = this.issued.get(identity);
    if (!entry) return undefined;
    this.issued.delete(identity);
    return entry.expiresAt >= this.now() ? entry.language : undefined;
  }

  private prune(): void {
    const now = this.now();
    for (const [id, entry] of this.issued) if (entry.expiresAt < now) this.issued.delete(id);
  }
}

export interface TurnstileConfig {
  siteKey: string;
  secret: string;
}

export function turnstileFromEnv(): TurnstileConfig | undefined {
  const siteKey = optionalEnv("TURNSTILE_SITE_KEY");
  const secret = optionalEnv("TURNSTILE_SECRET");
  return siteKey && secret ? { siteKey, secret } : undefined;
}

/** Warning when only one of TURNSTILE_SITE_KEY / TURNSTILE_SECRET is set (Turnstile stays off). */
export function turnstileEnvWarning(source: NodeJS.ProcessEnv = process.env): string | undefined {
  const site = Boolean(source.TURNSTILE_SITE_KEY?.trim());
  const secret = Boolean(source.TURNSTILE_SECRET?.trim());
  if (site === secret) return undefined;
  const missing = site ? "TURNSTILE_SECRET" : "TURNSTILE_SITE_KEY";
  return `[turnstile] only one of TURNSTILE_SITE_KEY / TURNSTILE_SECRET is set (${missing} missing): Turnstile is OFF`;
}

/**
 * Production requires Turnstile in front of POST /api/token (the browser button spends the daily
 * budget). ALLOW_BROWSER_WITHOUT_TURNSTILE=1 is the explicit override.
 */
export function turnstileRequired(source: NodeJS.ProcessEnv = process.env): boolean {
  return source.NODE_ENV === "production" && source.ALLOW_BROWSER_WITHOUT_TURNSTILE !== "1";
}

export type TurnstileVerifier = (token: string, ip: string) => Promise<boolean>;

const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/** Cloudflare Turnstile server-side check (5 s timeout; any failure = not verified). */
export function turnstileVerifier(secret: string): TurnstileVerifier {
  return async (token, ip) => {
    try {
      const res = await fetch(SITEVERIFY_URL, {
        method: "POST",
        body: new URLSearchParams({ secret, response: token, remoteip: ip }),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        console.error(`[turnstile] siteverify HTTP ${res.status}`);
        return false;
      }
      const body = (await res.json()) as { success?: boolean };
      return body.success === true;
    } catch (err) {
      console.error(`[turnstile] siteverify failed: ${(err as Error).message}`);
      return false;
    }
  };
}
