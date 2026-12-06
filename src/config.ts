import twilio from "twilio";
import type { Language } from "./session/types.js";

// Load .env if present (Node >= 20.12). Secrets are injected via the shell at run time, e.g.
//   TWILIO_AUTH_TOKEN="$(secret get '...')" ANTHROPIC_API_KEY="$(secret get '...')" pnpm start
try {
  process.loadEnvFile();
} catch {
  // no .env file: rely on the process environment
}

export function env(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing env var ${name} (see .env.example)`);
  }
  return value;
}

export function optionalEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

export const PORT = Number(optionalEnv("PORT") ?? "3100");

/** Strip scheme and trailing slash, e.g. "https://abc.trycloudflare.com/" -> "abc.trycloudflare.com". */
export function normalizeHost(raw: string): string {
  return raw.replace(/^(https?|wss?):\/\//, "").replace(/\/+$/, "");
}

/** PUBLIC_HOST if configured, otherwise the Host header (local testing), otherwise localhost. */
export function resolveHost(hostHeader: string | undefined): string {
  const configured = optionalEnv("PUBLIC_HOST");
  if (configured) return normalizeHost(configured);
  return hostHeader ?? `localhost:${PORT}`;
}

export function publicHost(): string {
  return normalizeHost(env("PUBLIC_HOST"));
}

export interface VoiceConfig {
  ttsProvider?: string;
  voice?: string;
}

export type VoiceRole = "INTAKE" | "MOCK" | "COACH";

/**
 * Default TTS voice per AI leg and language. Empty = ConversationRelay default for that language
 * (en-US default proven in the spike). id-ID voices are placeholders: unverified on a real call,
 * so they stay unset by default and can be set via env once confirmed.
 */
const VOICE_DEFAULTS: Record<Language, Record<VoiceRole, VoiceConfig>> = {
  "en-US": {
    INTAKE: {},
    // The mock opponent must sound different from the coach whisper.
    MOCK: { ttsProvider: "Amazon", voice: "Joanna-Neural" },
    COACH: {},
  },
  "id-ID": {
    INTAKE: {},
    MOCK: {},
    COACH: {},
  },
};

/** Env override: e.g. MOCK_TTS_PROVIDER_EN_US / MOCK_VOICE_ID_ID. */
export function voiceFor(role: VoiceRole, language: Language): VoiceConfig {
  const suffix = language.replace("-", "_").toUpperCase();
  const defaults = VOICE_DEFAULTS[language][role];
  const ttsProvider = optionalEnv(`${role}_TTS_PROVIDER_${suffix}`) ?? defaults.ttsProvider;
  const voice = optionalEnv(`${role}_VOICE_${suffix}`) ?? defaults.voice;
  return { ...(ttsProvider ? { ttsProvider } : {}), ...(voice ? { voice } : {}) };
}

/** Optional FORCE_LANGUAGE=en-US|id-ID override (invalid values are ignored). */
export function forcedLanguage(): string | undefined {
  return optionalEnv("FORCE_LANGUAGE");
}

/** REST request timeout (SDK default is 30 s); the orchestrator also races its own timeout. */
export const TWILIO_REST_TIMEOUT_MS = 15_000;

export function twilioClient(): twilio.Twilio {
  const accountSid = env("TWILIO_ACCOUNT_SID");
  const apiKey = optionalEnv("TWILIO_API_KEY_SID");
  const apiSecret = optionalEnv("TWILIO_API_KEY_SECRET");
  if (apiKey && apiSecret) {
    return twilio(apiKey, apiSecret, { accountSid, timeout: TWILIO_REST_TIMEOUT_MS });
  }
  return twilio(accountSid, env("TWILIO_AUTH_TOKEN"), { timeout: TWILIO_REST_TIMEOUT_MS });
}

/**
 * Client authenticated with the account's own Auth Token (never the API key): reading the account
 * balance needs main-account credentials. Undefined without TWILIO_AUTH_TOKEN.
 */
export function twilioAccountClient(): twilio.Twilio | undefined {
  const accountSid = optionalEnv("TWILIO_ACCOUNT_SID");
  const authToken = optionalEnv("TWILIO_AUTH_TOKEN");
  if (!accountSid || !authToken) return undefined;
  return twilio(accountSid, authToken, { timeout: TWILIO_REST_TIMEOUT_MS });
}

/** Print a Twilio REST error with code / message / moreInfo. */
export function printTwilioError(context: string, err: unknown): void {
  const e = err as { code?: number; status?: number; message?: string; moreInfo?: string };
  console.error(
    `[ERROR] ${context} status=${e.status ?? "-"} code=${e.code ?? "-"} message=${e.message ?? String(err)} moreInfo=${e.moreInfo ?? "-"}`,
  );
}
