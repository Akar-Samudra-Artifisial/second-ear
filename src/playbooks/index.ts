import type { Language } from "../session/types.js";
import { cancelSubscription } from "./cancel-subscription.js";
import type { Playbook, PlaybookStrings } from "./types.js";

export const DEFAULT_PLAYBOOK_ID = cancelSubscription.id;

const PLAYBOOKS = new Map<string, Playbook>([[cancelSubscription.id, cancelSubscription]]);

export function getPlaybook(id: string | undefined): Playbook {
  return (id ? PLAYBOOKS.get(id) : undefined) ?? cancelSubscription;
}

export function playbookStrings(id: string | undefined, language: Language): PlaybookStrings {
  return getPlaybook(id).strings[language];
}

/** M1 coach heuristic: first matching rule for what the opponent just said, else the default tip. */
export function pickWhisper(strings: PlaybookStrings, opponentText: string): string {
  const rule = strings.coach.rules.find((r) => r.pattern.test(opponentText));
  return rule?.whisper ?? strings.coach.defaultWhisper;
}

/**
 * Scripted opponent line for when the LLM fails: the step after the furthest tactic the opponent
 * already used (by any earlier line, scripted or LLM), so an answered question is never asked
 * again. Once the last step was used, the closing line.
 */
export function nextFallbackLine(strings: PlaybookStrings, opponentLines: readonly string[]): string {
  const steps = strings.opponent.fallbackSteps;
  let furthest = -1;
  steps.forEach((step, index) => {
    if (opponentLines.some((line) => step.covers.test(line))) furthest = index;
  });
  return steps[furthest + 1]?.line ?? strings.opponent.closingLine;
}

export type { FallbackStep, Playbook, PlaybookStrings } from "./types.js";
