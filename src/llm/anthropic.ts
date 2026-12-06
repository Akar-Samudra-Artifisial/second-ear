import Anthropic from "@anthropic-ai/sdk";
import { optionalEnv } from "../config.js";
import { COACH_TOOL, type CoachLlm } from "../coach/engine.js";
import { DEFAULT_RECEIPT_MODEL, RECEIPT_SCHEMA, type ReceiptLlm } from "../receipt/builder.js";
import type { Language } from "../session/types.js";

export const LLM_MODEL = optionalEnv("LLM_MODEL") ?? "claude-haiku-5-5";

const LANGUAGE_NAMES: Record<Language, string> = {
  "en-US": "English",
  "id-ID": "Indonesian (Bahasa Indonesia)",
};

export function replyInstruction(language: Language): string {
  return `Reply in ${LANGUAGE_NAMES[language]}.`;
}

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface LlmClient {
  reply(input: { system: string; history: ChatTurn[]; language: Language; maxTokens?: number; signal?: AbortSignal }): Promise<string>;
}

/** Spoken replies are capped at this many sentences. */
export const MAX_SPOKEN_SENTENCES = 2;

/**
 * Trim model text to at most `maxSentences` complete sentences. When the output was cut off
 * (`truncated`), a trailing unfinished sentence is dropped rather than spoken half-way. Returns
 * "" when nothing complete is left.
 */
export function spokenReply(text: string, truncated: boolean, maxSentences = MAX_SPOKEN_SENTENCES): string {
  const clean = text.replace(/\s+/g, " ").trim();
  const sentences = clean.match(/[^.!?…]+(?:[.!?…]+["')\]]*|$)/g)?.map((s) => s.trim()).filter(Boolean) ?? [];
  const complete = (s: string): boolean => /[.!?…]["')\]]*$/.test(s);
  const kept = truncated && sentences.length > 0 && !complete(sentences.at(-1) ?? "") ? sentences.slice(0, -1) : sentences;
  return kept.slice(0, maxSentences).join(" ");
}

/** Model of the whisper coach (`COACH_MODEL`, default {@link LLM_MODEL}). */
export const COACH_MODEL = optionalEnv("COACH_MODEL") ?? LLM_MODEL;

/**
 * Coach decision client: one forced `coach_decision` tool call, thinking off, system prompt cached
 * (it only depends on playbook + language). Returns the raw tool input; the engine validates it.
 * Undefined without ANTHROPIC_API_KEY (the coach then uses keyword rules).
 */
export function createCoachLlm(): CoachLlm | undefined {
  const apiKey = optionalEnv("ANTHROPIC_API_KEY");
  if (!apiKey) return undefined;
  // The engine enforces its own 2.5 s deadline; no SDK retries inside that window.
  const client = new Anthropic({ apiKey, timeout: 5_000, maxRetries: 0 });
  return {
    async decide({ system, user, signal }) {
      const message = await client.messages.create(
        {
          model: COACH_MODEL,
          max_tokens: 300,
          thinking: { type: "disabled" },
          system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
          tools: [COACH_TOOL],
          tool_choice: { type: "tool", name: COACH_TOOL.name },
          messages: [{ role: "user", content: user }],
        },
        { signal },
      );
      const call = message.content.find((block) => block.type === "tool_use");
      if (!call) throw new Error(`coach model returned no tool call (stop_reason=${message.stop_reason})`);
      return call.input;
    },
  };
}

/** Model of the receipt summary (`RECEIPT_MODEL`, default claude-sonnet-5-5). */
export const RECEIPT_MODEL = optionalEnv("RECEIPT_MODEL") ?? DEFAULT_RECEIPT_MODEL;

/**
 * Receipt summary client: one structured-output (JSON schema) answer, no thinking before it.
 * The builder validates the output (anti-hallucination) and enforces its own timeout.
 * Undefined without ANTHROPIC_API_KEY (the receipt keeps its deterministic summary).
 */
export function createReceiptLlm(): ReceiptLlm | undefined {
  const apiKey = optionalEnv("ANTHROPIC_API_KEY");
  if (!apiKey) return undefined;
  const client = new Anthropic({ apiKey, timeout: 20_000, maxRetries: 0 });
  return {
    async summarize({ system, user, signal }) {
      const message = await client.messages.create(
        {
          model: RECEIPT_MODEL,
          max_tokens: 800,
          // Sonnet 5.5 rejects `disabled` (and a forced tool_choice); `between_tools` = no thinking.
          thinking: { type: RECEIPT_MODEL.startsWith("claude-sonnet-5") ? "between_tools" : "disabled" },
          system,
          output_config: { format: { type: "json_schema", schema: RECEIPT_SCHEMA } },
          messages: [{ role: "user", content: user }],
        },
        { signal },
      );
      const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
      if (!text) throw new Error(`receipt model returned no text (stop_reason=${message.stop_reason})`);
      return text;
    },
  };
}

/** Real Anthropic client, or undefined when ANTHROPIC_API_KEY is not set (callers fall back). */
export function createLlmClient(): LlmClient | undefined {
  const apiKey = optionalEnv("ANTHROPIC_API_KEY");
  if (!apiKey) return undefined;
  // A live call cannot wait for a retry: the mock relay speaks a filler line after
  // MOCK_REPLY_DEADLINE_MS and gives up (scripted line) at MOCK_REPLY_GIVE_UP_MS, aborting via
  // `signal`. The SDK timeout is only a backstop just above that (was 10 s + 1 retry, ~20 s silence).
  const client = new Anthropic({ apiKey, timeout: 8_000, maxRetries: 0 });
  return {
    async reply({ system, history, language, maxTokens = 200, signal }) {
      const message = await client.messages.create(
        {
          model: LLM_MODEL,
          max_tokens: maxTokens,
          // Haiku 5.5 thinks adaptively by default: on longer histories the thinking block used the
          // whole budget and no text came back (stop_reason=max_tokens). A spoken line needs none.
          thinking: { type: "disabled" },
          system: `${system}\n${replyInstruction(language)} Answer with at most ${MAX_SPOKEN_SENTENCES} short spoken sentences.`,
          messages: history,
        },
        signal ? { signal } : {},
      );
      const raw = message.content
        .map((block) => (block.type === "text" ? block.text : ""))
        .join(" ");
      const text = spokenReply(raw, message.stop_reason === "max_tokens");
      if (!text) throw new Error(`LLM returned no usable text (stop_reason=${message.stop_reason})`);
      return text;
    },
  };
}
