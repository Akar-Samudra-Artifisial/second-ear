import type { SessionStore } from "../session/store.js";
import { sessionIdFromConferenceName } from "../session/types.js";
import type { Orchestrator } from "./orchestrator.js";

type Body = Record<string, string | undefined>;

/** Handle a <Conference statusCallback> event. Returns a short description for logging. */
export async function handleConferenceStatus(body: Body, store: SessionStore, orch: Orchestrator): Promise<string> {
  const event = body.StatusCallbackEvent ?? "";
  const session = store.get(sessionIdFromConferenceName(body.FriendlyName)) ?? store.byCallSid(body.CallSid);
  if (!session) return `${event}: unknown session (${body.FriendlyName ?? "-"})`;

  const label = body.ParticipantLabel;
  const isUser = label === "user" || (!!body.CallSid && body.CallSid === session.userCallSid);

  switch (event) {
    case "participant-join":
      if (isUser && body.ConferenceSid && body.CallSid) {
        await orch.onUserJoined(session, body.ConferenceSid, body.CallSid);
      }
      break;
    case "participant-leave":
      // Caller left: the practice call is over. Counterpart left: recap to the caller, then end.
      if (isUser) await orch.endConference(session, `${label ?? "participant"}-left`);
      else if (label === "opponent") await orch.onOpponentLeft(session);
      break;
    case "conference-end":
      orch.markEnded(session);
      break;
    default:
      break;
  }
  return `${event} session=${session.id} label=${label ?? "-"}`;
}
