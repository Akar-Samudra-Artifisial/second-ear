/**
 * Have Twilio CALL your phone and run the normal Second Ear flow (intake -> conference -> mock
 * opponent -> coach whisper). Useful when you cannot place an international call to TWILIO_NUMBER.
 *
 * This PLACES A REAL, BILLED CALL unless --dry-run is given. It does not change any Twilio settings.
 *   TWILIO_AUTH_TOKEN="$(secret get '...')" pnpm call-me [--to +62...] [--lang id-ID|en-US] [--dry-run]
 *
 * The server must be reachable at https://PUBLIC_HOST. The call still goes through the server's
 * guard (daily / concurrent limits, kill switch) with the dialled number as the caller identity.
 */
import { parseArgs } from "node:util";
import { env, optionalEnv, printTwilioError, publicHost, twilioClient } from "../src/config.js";
import { limitsFromEnv, timeLimitSeconds } from "../src/guard/limits.js";
import { maskPhone } from "../src/log.js";
import { CALL_ME_MARKER } from "../src/session/caller.js";
import { isLanguage, LANGUAGES } from "../src/session/types.js";

const USAGE = `Usage: pnpm call-me [--to <E.164>] [--lang ${LANGUAGES.join("|")}] [--dry-run]

  --to       Number to call (default: HP_USER from .env)
  --lang     Session language (default: id-ID)
  --dry-run  Print what would be called; place no call
  --help     Show this help

Env: TWILIO_NUMBER, PUBLIC_HOST, HP_USER, TWILIO_ACCOUNT_SID + TWILIO_AUTH_TOKEN (or API key),
     optional SEND_DIGITS_USER (e.g. "wwwwww0" to pass a carrier anti-spam IVR).`;

function fail(message: string): never {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(1);
}

async function main(): Promise<void> {
  let values: { to?: string; lang?: string; "dry-run"?: boolean; help?: boolean };
  try {
    ({ values } = parseArgs({
      options: {
        to: { type: "string" },
        lang: { type: "string", default: "id-ID" },
        "dry-run": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
    }));
  } catch (err) {
    fail((err as Error).message);
  }
  if (values.help) {
    console.log(USAGE);
    return;
  }

  const lang = values.lang ?? "id-ID";
  if (!isLanguage(lang)) fail(`--lang must be one of ${LANGUAGES.join(", ")}, got "${lang}"`);
  const to = values.to?.trim() || env("HP_USER");
  if (!/^\+[1-9]\d{6,14}$/.test(to)) fail(`--to / HP_USER must be an E.164 number like +62812..., got ${maskPhone(to)}`);
  const from = env("TWILIO_NUMBER");
  const host = publicHost();
  const timeLimit = timeLimitSeconds(limitsFromEnv());
  const sendDigits = optionalEnv("SEND_DIGITS_USER");

  const query = new URLSearchParams({ direction: CALL_ME_MARKER, lang });
  const params = {
    to,
    from,
    url: `https://${host}/twiml/inbound?${query.toString()}`,
    method: "POST",
    timeLimit,
    ...(sendDigits ? { sendDigits } : {}),
    statusCallback: `https://${host}/status/call`,
    statusCallbackMethod: "POST",
    statusCallbackEvent: ["initiated", "ringing", "answered", "completed"],
  };

  console.log(
    `${values["dry-run"] ? "[dry-run] would call" : "Calling"} ${maskPhone(to)} from ${maskPhone(from)} ` +
      `(lang=${lang}, timeLimit=${timeLimit}s${sendDigits ? ", sendDigits set" : ""})`,
  );
  console.log(`  TwiML URL: ${params.url}`);
  if (values["dry-run"]) return;

  const call = await twilioClient().calls.create(params);
  console.log(`  CallSid: ${call.sid} (status: ${call.status})`);
}

main().catch((err: unknown) => {
  printTwilioError("call-me failed", err);
  process.exit(1);
});
