import twilio from "twilio";
import type { VoiceConfig } from "../config.js";
import type { Language } from "../session/types.js";

type VoiceResponse = twilio.twiml.VoiceResponse;

const SAY_VOICE: Record<Language, { voice: "Polly.Joanna-Neural" | "Google.id-ID-Standard-A"; language: "en-US" | "id-ID" }> = {
  "en-US": { voice: "Polly.Joanna-Neural", language: "en-US" },
  "id-ID": { voice: "Google.id-ID-Standard-A", language: "id-ID" },
};

function say(twiml: VoiceResponse, text: string, language: Language): void {
  twiml.say(SAY_VOICE[language], text);
}

interface RelayOptions {
  host: string;
  path: "/relay/intake" | "/relay/mock" | "/relay/coach";
  sessionId: string;
  /** Per-session secret; the WebSocket upgrade requires it when no valid Twilio signature is sent. */
  relayToken: string;
  language: Language;
  welcomeGreeting: string;
  voice: VoiceConfig;
  /** Coach whispers must never be cut off by the (mixed) conference audio. */
  nonInterruptible?: boolean;
}

export function relayUrl(host: string, path: RelayOptions["path"], sessionId: string, relayToken: string): string {
  const query = new URLSearchParams({ session: sessionId, token: relayToken });
  return `wss://${host}${path}?${query.toString()}`;
}

function connectRelay(twiml: VoiceResponse, opts: RelayOptions, action?: string): void {
  const connect = twiml.connect(action ? { action, method: "POST" } : {});
  const relay = connect.conversationRelay({
    url: relayUrl(opts.host, opts.path, opts.sessionId, opts.relayToken),
    language: opts.language,
    welcomeGreeting: opts.welcomeGreeting,
    ...opts.voice,
    ...(opts.nonInterruptible ? { interruptible: "none", welcomeGreetingInterruptible: "none" } : {}),
  });
  relay.parameter({ name: "sessionId", value: opts.sessionId });
}

/** Inbound call: AI intake over ConversationRelay, then <Connect action> hands off to the conference. */
export function inboundTwiml(opts: {
  host: string;
  sessionId: string;
  relayToken: string;
  language: Language;
  greeting: string;
  voice: VoiceConfig;
}): string {
  const twiml = new twilio.twiml.VoiceResponse();
  connectRelay(
    twiml,
    { ...opts, path: "/relay/intake", welcomeGreeting: opts.greeting },
    `https://${opts.host}/twiml/after-intake?sessionId=${opts.sessionId}`,
  );
  return twiml.toString();
}

/** After intake: put the caller (label "user") into the per-session conference. */
export function conferenceJoinTwiml(opts: {
  host: string;
  conferenceName: string;
  language: Language;
  connecting: string;
  goodbye: string;
  timeLimitSec: number;
}): string {
  const twiml = new twilio.twiml.VoiceResponse();
  // TODO(M2, real mode): <Start><Transcription> on the user leg for coach context.
  say(twiml, opts.connecting, opts.language);
  const dial = twiml.dial({ timeLimit: opts.timeLimitSec });
  dial.conference(
    {
      participantLabel: "user",
      startConferenceOnEnter: true,
      // Session end is decided server-side (orchestrator), not by the user leg.
      endConferenceOnExit: false,
      beep: "false",
      waitUrl: "",
      statusCallback: `https://${opts.host}/status/conference`,
      statusCallbackMethod: "POST",
      statusCallbackEvent: ["start", "end", "join", "leave"],
    },
    opts.conferenceName,
  );
  say(twiml, opts.goodbye, opts.language);
  twiml.hangup();
  return twiml.toString();
}

/** TwiML App AP_MOCK: the placeholder counterpart (demo mode). */
export function mockOpponentTwiml(opts: {
  host: string;
  sessionId: string;
  relayToken: string;
  language: Language;
  greeting: string;
  voice: VoiceConfig;
}): string {
  const twiml = new twilio.twiml.VoiceResponse();
  connectRelay(twiml, { ...opts, path: "/relay/mock", welcomeGreeting: opts.greeting });
  return twiml.toString();
}

/** TwiML App AP_COACH: whisper-only leg (joined with coaching=true, callSidToCoach=user). */
export function coachTwiml(opts: {
  host: string;
  sessionId: string;
  relayToken: string;
  language: Language;
  greeting: string;
  voice: VoiceConfig;
}): string {
  const twiml = new twilio.twiml.VoiceResponse();
  connectRelay(twiml, {
    ...opts,
    path: "/relay/coach",
    welcomeGreeting: opts.greeting,
    nonInterruptible: true,
  });
  return twiml.toString();
}

/**
 * Real mode (stub for M2): TwiML for the outbound PSTN counterpart. The AI disclosure is ALWAYS
 * played before they join the conference.
 */
export function realOpponentTwiml(opts: {
  host: string;
  conferenceName: string;
  language: Language;
  disclosure: string;
  timeLimitSec: number;
}): string {
  const twiml = new twilio.twiml.VoiceResponse();
  say(twiml, opts.disclosure, opts.language);
  twiml.dial({ timeLimit: opts.timeLimitSec }).conference(
    {
      participantLabel: "opponent",
      startConferenceOnEnter: true,
      endConferenceOnExit: false,
      beep: "false",
      statusCallback: `https://${opts.host}/status/conference`,
      statusCallbackMethod: "POST",
      statusCallbackEvent: ["join", "leave"],
    },
    opts.conferenceName,
  );
  return twiml.toString();
}

export function hangupTwiml(): string {
  const twiml = new twilio.twiml.VoiceResponse();
  twiml.hangup();
  return twiml.toString();
}

/** Kill switch / limit reached / bad state: speak and hang up. */
export function rejectTwiml(message: string, language: Language): string {
  const twiml = new twilio.twiml.VoiceResponse();
  say(twiml, message, language);
  twiml.hangup();
  return twiml.toString();
}
