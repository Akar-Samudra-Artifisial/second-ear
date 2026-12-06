/**
 * Create/update the two TwiML Apps Second Ear dials into conferences:
 *   second-ear-mock  -> https://PUBLIC_HOST/twiml/mock   (TWIML_APP_MOCK_SID)
 *   second-ear-coach -> https://PUBLIC_HOST/twiml/coach  (TWIML_APP_COACH_SID)
 * With --number, also points TWILIO_NUMBER's Voice URL at https://PUBLIC_HOST/twiml/inbound and its
 * Status Callback at https://PUBLIC_HOST/status/call (frees the slot when a caller hangs up early).
 * With --browser, also creates/updates the "Call from browser" app (Voice JS SDK):
 *   second-ear-browser -> https://PUBLIC_HOST/twiml/browser (TWIML_APP_BROWSER_SID),
 *   status callback https://PUBLIC_HOST/status/call.
 * It does NOT create the API key (TWILIO_API_KEY_SID / TWILIO_API_KEY_SECRET): see deploy/README.md.
 *
 * This WRITES to your Twilio account. It does not place calls or buy anything.
 *   TWILIO_AUTH_TOKEN="$(secret get '...')" pnpm setup-twilio [--number] [--browser]
 */
import { env, optionalEnv, printTwilioError, publicHost, twilioClient } from "../src/config.js";
import { maskPhone } from "../src/log.js";

const client = twilioClient();
const host = publicHost();

async function upsertApp(friendlyName: string, path: string, envName: string, statusPath?: string): Promise<void> {
  const voiceUrl = `https://${host}${path}`;
  const status = statusPath ? { statusCallback: `https://${host}${statusPath}`, statusCallbackMethod: "POST" } : {};
  const existingSid =
    optionalEnv(envName) ?? (await client.applications.list({ friendlyName, limit: 1 }))[0]?.sid;
  const app = existingSid
    ? await client.applications(existingSid).update({ voiceUrl, voiceMethod: "POST", ...status })
    : await client.applications.create({ friendlyName, voiceUrl, voiceMethod: "POST", ...status });
  console.log(`${existingSid ? "Updated" : "Created"} TwiML App ${app.friendlyName} -> ${app.voiceUrl}`);
  console.log(`  ${envName}=${app.sid}`);
}

async function pointNumber(): Promise<void> {
  const number = env("TWILIO_NUMBER");
  const [incoming] = await client.incomingPhoneNumbers.list({ phoneNumber: number, limit: 1 });
  if (!incoming) throw new Error(`TWILIO_NUMBER ${maskPhone(number)} not found on this account`);
  const voiceUrl = `https://${host}/twiml/inbound`;
  const statusCallback = `https://${host}/status/call`;
  console.log(`Number ${maskPhone(number)} Voice URL: ${incoming.voiceUrl || "(none)"} -> ${voiceUrl}`);
  console.log(`  Status Callback: ${incoming.statusCallback || "(none)"} -> ${statusCallback}`);
  await client
    .incomingPhoneNumbers(incoming.sid)
    .update({ voiceUrl, voiceMethod: "POST", statusCallback, statusCallbackMethod: "POST" });
  console.log("  updated (note the previous URL above if you want to restore it)");
}

async function main(): Promise<void> {
  await upsertApp("second-ear-mock", "/twiml/mock", "TWIML_APP_MOCK_SID");
  await upsertApp("second-ear-coach", "/twiml/coach", "TWIML_APP_COACH_SID");
  if (process.argv.includes("--browser")) {
    // The browser caller's own call reports to /status/call too, so a hang-up frees the slot.
    await upsertApp("second-ear-browser", "/twiml/browser", "TWIML_APP_BROWSER_SID", "/status/call");
  } else {
    console.log("Skipped browser TwiML App (pass --browser to create/update it).");
  }
  if (process.argv.includes("--number")) await pointNumber();
  else console.log("Skipped number Voice URL (pass --number to set it).");
}

main().catch((err) => {
  printTwilioError("setup-twilio failed", err);
  process.exit(1);
});
