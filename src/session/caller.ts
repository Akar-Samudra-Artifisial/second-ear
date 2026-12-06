import { isLanguage, languageForCaller, type Language } from "./types.js";

/** Query marker `pnpm call-me` puts on the outbound call's TwiML URL. */
export const CALL_ME_MARKER = "outbound-callme";

export interface CallerContext {
  /** The user's phone number (identity for language, limits and allowlist). */
  caller: string;
  language: Language;
  /** True when this is a `pnpm call-me` call that Twilio dialled out to the user. */
  outbound: boolean;
}

type Params = Record<string, unknown>;

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/**
 * Who the session belongs to. On an inbound call that is `From`. On a `pnpm call-me` call Twilio
 * dials the user, so `From` is our Twilio number and the user is `To`.
 *
 * The outbound branch needs BOTH the signed body field `Direction=outbound-api` (only calls created
 * through our account's REST API carry it; public callers always arrive as `inbound`) AND the
 * `direction=outbound-callme` query marker. Query params are ignored otherwise, so a public caller
 * cannot pick another identity or language via the URL.
 */
export function resolveCallerContext(body: Params, query: Params, forced?: string): CallerContext {
  const outbound = str(body.Direction) === "outbound-api" && str(query.direction) === CALL_ME_MARKER;
  if (outbound) {
    const caller = str(body.To) ?? "unknown";
    const requested = str(query.lang);
    const language = isLanguage(requested) ? requested : languageForCaller(caller, forced);
    return { caller, language, outbound };
  }
  const caller = str(body.From) ?? "unknown";
  return { caller, language: languageForCaller(caller, forced), outbound: false };
}
