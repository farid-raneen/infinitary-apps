import type { Api, AssistantMessage, Message, Model, ToolCall } from "@earendil-works/pi-ai";

/**
 * Google's documented fallback `thought_signature` for OpenAI-compatible Chat
 * Completions requests when a historical tool call carries no captured
 * signature (for example, a turn saved before signature capture or migrated
 * from another model). Sent only to Google OpenAI-compatible hosts.
 */
export const GOOGLE_SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

const REGIONAL_AIPLATFORM_HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?-aiplatform\.googleapis\.com$/;

/**
 * Whether `hostname` is a Google Vertex AI or Gemini OpenAI-compatible host
 * (`aiplatform.googleapis.com`, `<region>-aiplatform.googleapis.com`, or
 * `generativelanguage.googleapis.com`).
 */
export function isGoogleOpenAICompatHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  return (
    host === "aiplatform.googleapis.com" ||
    host === "generativelanguage.googleapis.com" ||
    REGIONAL_AIPLATFORM_HOST.test(host)
  );
}

/** Reads `extra_content.google.thought_signature` when present as a non-empty string. */
export function readGoogleThoughtSignature(extraContent: unknown): string | undefined {
  if (!isPlainObject(extraContent)) return undefined;
  const google = extraContent.google;
  if (!isPlainObject(google)) return undefined;
  const signature = google.thought_signature;
  return typeof signature === "string" && signature.length > 0 ? signature : undefined;
}

export type GoogleThoughtSignatureCollector = {
  /** Observes one streaming SSE chunk or non-streaming Chat Completions response object. */
  observe: (payload: unknown) => void;
  /** Attaches captured signatures onto the finished `AssistantMessage`'s `toolCall` blocks. */
  applyToMessage: (message: AssistantMessage) => void;
  /** Snapshot of captured signatures keyed by `tool_call.id`. */
  signatures: () => ReadonlyMap<string, string>;
};

/**
 * Captures `extra_content.google.thought_signature` from incoming Chat
 * Completions responses — both streaming SSE (`choices[].delta.tool_calls[]`
 * and `choices[].delta.extra_content`) and non-streaming responses
 * (`choices[].message.tool_calls[]` and `choices[].message.extra_content`).
 */
export function createGoogleThoughtSignatureCollector(): GoogleThoughtSignatureCollector {
  const byId = new Map<string, string>();
  const byIndex = new Map<number, string>();
  const idByIndex = new Map<number, string>();
  let messageLevelSignature: string | undefined;

  const observeContainer = (container: unknown): void => {
    if (!isPlainObject(container)) return;
    const containerSignature = readGoogleThoughtSignature(container.extra_content);
    if (containerSignature) messageLevelSignature = containerSignature;
    if (!Array.isArray(container.tool_calls)) return;
    for (const [position, rawCall] of container.tool_calls.entries()) {
      if (!isPlainObject(rawCall)) continue;
      const index = typeof rawCall.index === "number" ? rawCall.index : undefined;
      const id = typeof rawCall.id === "string" && rawCall.id.length > 0 ? rawCall.id : undefined;
      if (id !== undefined && index !== undefined) {
        idByIndex.set(index, id);
        const earlier = byIndex.get(index);
        if (earlier && !byId.has(id)) byId.set(id, earlier);
      }
      const signature = readGoogleThoughtSignature(rawCall.extra_content);
      if (!signature) continue;
      if (id !== undefined) {
        byId.set(id, signature);
        if (index !== undefined) byIndex.set(index, signature);
      } else if (index !== undefined) {
        byIndex.set(index, signature);
        const knownId = idByIndex.get(index);
        if (knownId) byId.set(knownId, signature);
      } else {
        byIndex.set(position, signature);
      }
    }
  };

  return {
    observe(payload: unknown): void {
      if (!isPlainObject(payload) || !Array.isArray(payload.choices)) return;
      for (const choice of payload.choices) {
        if (!isPlainObject(choice)) continue;
        observeContainer(choice.delta);
        observeContainer(choice.message);
      }
    },
    applyToMessage(message: AssistantMessage): void {
      const toolCalls = message.content.filter(
        (block): block is ToolCall => block.type === "toolCall",
      );
      if (toolCalls.length === 0) return;
      for (const [position, call] of toolCalls.entries()) {
        const mappedId = idByIndex.get(position);
        const indexMatch =
          mappedId === undefined || mappedId === call.id ? byIndex.get(position) : undefined;
        const signature =
          byId.get(call.id) ?? indexMatch ?? (position === 0 ? messageLevelSignature : undefined);
        if (signature) call.thoughtSignature = signature;
      }
    },
    signatures(): ReadonlyMap<string, string> {
      return new Map(byId);
    },
  };
}

/**
 * Re-attaches captured `extra_content.google.thought_signature` values onto
 * outbound Chat Completions assistant `tool_calls`, preserving existing
 * `extra_content` keys and never mutating non-matching messages.
 *
 * When `options.fallbackMissing` is true (Google OpenAI-compatible hosts only)
 * and an assistant message's `tool_calls` have no captured signature, attaches
 * Google's `skip_thought_signature_validator` fallback so Vertex AI / Gemini
 * accepts synthetic, legacy, or cross-provider tool history.
 */
export function attachGoogleThoughtSignatures(
  body: Record<string, unknown>,
  contextMessages: readonly Message[],
  model: Pick<Model<Api>, "provider" | "api" | "id">,
  options: { fallbackMissing: boolean },
): void {
  const capturedById = new Map<string, string>();
  for (const msg of contextMessages) {
    if (msg.role !== "assistant") continue;
    if (msg.stopReason === "error" || msg.stopReason === "aborted") continue;
    if (msg.provider !== model.provider || msg.api !== model.api || msg.model !== model.id)
      continue;
    for (const block of msg.content) {
      if (block.type !== "toolCall") continue;
      if (
        typeof block.thoughtSignature === "string" &&
        block.thoughtSignature.length > 0 &&
        !isLegacyOpenRouterReasoningDetail(block.thoughtSignature)
      ) {
        capturedById.set(block.id, block.thoughtSignature);
      }
    }
  }
  if (!options.fallbackMissing && capturedById.size === 0) return;
  if (!Array.isArray(body.messages)) return;

  let changedAny = false;
  const nextMessages = body.messages.map((message) => {
    if (
      !isPlainObject(message) ||
      message.role !== "assistant" ||
      !Array.isArray(message.tool_calls) ||
      message.tool_calls.length === 0
    ) {
      return message;
    }
    const hasAnySignature = message.tool_calls.some(
      (call) =>
        isPlainObject(call) &&
        Boolean(
          readGoogleThoughtSignature(call.extra_content) ||
            (typeof call.id === "string" && capturedById.has(call.id)),
        ),
    );
    if (!hasAnySignature && !options.fallbackMissing) return message;

    let changedMessage = false;
    const nextCalls = message.tool_calls.map((call) => {
      if (!isPlainObject(call)) return call;
      if (readGoogleThoughtSignature(call.extra_content)) return call;
      const captured = typeof call.id === "string" ? capturedById.get(call.id) : undefined;
      const signature =
        captured ??
        (!hasAnySignature && options.fallbackMissing ? GOOGLE_SKIP_THOUGHT_SIGNATURE : undefined);
      if (!signature) return call;
      changedMessage = true;
      return {
        ...call,
        extra_content: withGoogleThoughtSignature(call.extra_content, signature),
      };
    });
    if (!changedMessage) return message;
    changedAny = true;
    return { ...message, tool_calls: nextCalls };
  });

  if (changedAny) body.messages = nextMessages;
}

function withGoogleThoughtSignature(
  existingExtraContent: unknown,
  signature: string,
): Record<string, unknown> {
  const extra = isPlainObject(existingExtraContent) ? existingExtraContent : {};
  const google = isPlainObject(extra.google) ? extra.google : {};
  return {
    ...extra,
    google: {
      ...google,
      thought_signature: signature,
    },
  };
}

/**
 * Older OpenRouter sessions stored encrypted `reasoning_details` JSON objects
 * on `ToolCall.thoughtSignature` (`decodeLegacyToolCallReasoningDetail` in Pi).
 * Never mistake those for a Google `thought_signature`.
 */
function isLegacyOpenRouterReasoningDetail(signature: string): boolean {
  if (!signature.startsWith("{")) return false;
  try {
    const parsed = JSON.parse(signature) as unknown;
    return (
      isPlainObject(parsed) &&
      parsed.type === "reasoning.encrypted" &&
      typeof parsed.id === "string" &&
      parsed.id.length > 0 &&
      typeof parsed.data === "string" &&
      parsed.data.length > 0
    );
  } catch {
    return false;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
