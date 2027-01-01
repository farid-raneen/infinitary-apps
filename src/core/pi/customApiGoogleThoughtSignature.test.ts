import { type AssistantMessage, type Message, normalizeContext } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { customChatText } from "../../../tests/helpers/customApiDialect";
import {
  replayedVertexToolTurns,
  startVertexOpenAiGateway,
  type VertexOpenAiGateway,
  type VertexOpenAiGatewayOptions,
} from "../../../tests/helpers/vertexOpenAiGateway";
import { checkCustomApiModel } from "./customApiCheck";
import {
  attachGoogleThoughtSignatures,
  createGoogleThoughtSignatureCollector,
  GOOGLE_SKIP_THOUGHT_SIGNATURE,
  isGoogleOpenAICompatHost,
  readGoogleThoughtSignature,
} from "./customApiGoogleThoughtSignature";
import { generateCustomApi } from "./customApiProtocol";
import type { CustomApiTransport } from "./customApiTransport";

const gateways: VertexOpenAiGateway[] = [];
afterEach(async () => {
  await Promise.all(gateways.splice(0).map((gateway) => gateway.close()));
});

async function vertexGateway(options: VertexOpenAiGatewayOptions = {}) {
  const started = await startVertexOpenAiGateway(options);
  gateways.push(started);
  return started;
}

function candidate(baseUrl: string, model = "google/gemini-3-flash-preview") {
  return {
    protocol: "openai-completions",
    model,
    baseUrl,
    mode: "local",
    credential: { kind: "bearer", key: "lab-key-not-a-real-key-0123456789" },
    credentialRevision: "vertex-lab-revision",
    limits: { context: 1_048_576, output: 65_536 },
    storage: { kind: "no-store" },
  } as const;
}

function assistantToolMessage(
  calls: { id: string; name: string; thoughtSignature?: string }[],
  overrides: Partial<Pick<AssistantMessage, "provider" | "api" | "model" | "stopReason">> = {},
): AssistantMessage {
  return {
    role: "assistant",
    api: overrides.api ?? "openai-completions",
    provider: overrides.provider ?? "firstmate-custom",
    model: overrides.model ?? "google/gemini-4-neon",
    content: calls.map((call) => ({
      type: "toolCall" as const,
      id: call.id,
      name: call.name,
      arguments: { text: "OK" },
      ...(call.thoughtSignature !== undefined ? { thoughtSignature: call.thoughtSignature } : {}),
    })),
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: overrides.stopReason ?? "toolUse",
    timestamp: 0,
  };
}

describe("Google Vertex AI / Gemini OpenAI-compatible host scoping", () => {
  it("recognizes Vertex AI and Gemini OpenAI-compatible hosts and rejects all others", () => {
    for (const host of [
      "aiplatform.googleapis.com",
      "AIPLATFORM.GOOGLEAPIS.COM.",
      "us-central1-aiplatform.googleapis.com",
      "europe-west4-aiplatform.googleapis.com",
      "global-aiplatform.googleapis.com",
      "generativelanguage.googleapis.com",
      "generativelanguage.googleapis.com.",
    ]) {
      expect(isGoogleOpenAICompatHost(host), host).toBe(true);
    }

    for (const host of [
      "",
      "127.0.0.1",
      "localhost",
      "api.openai.com",
      "api.anthropic.com",
      "openrouter.ai",
      "litellm.internal.example",
      "-aiplatform.googleapis.com",
      "evil.us-central1-aiplatform.googleapis.com",
      "aiplatform.googleapis.com.attacker.example",
      "notgenerativelanguage.googleapis.com",
      "sub.generativelanguage.googleapis.com",
    ]) {
      expect(isGoogleOpenAICompatHost(host), host).toBe(false);
    }
  });
});

describe("Google extra_content.google.thought_signature collector", () => {
  it("captures streaming SSE tool_call signatures across split chunks and parallel calls", () => {
    const collector = createGoogleThoughtSignatureCollector();
    // Chunk 1: first parallel call with id only; chunk 2: signature on same index without id.
    collector.observe({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_first",
                type: "function",
                function: { name: "echo_a", arguments: '{"text":' },
              },
            ],
          },
        },
      ],
    });
    collector.observe({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                function: { arguments: '"OK"}' },
                extra_content: { google: { thought_signature: "sig-parallel-0" } },
              },
              {
                index: 1,
                id: "call_second",
                type: "function",
                function: { name: "echo_b", arguments: '{"text":"OK"}' },
              },
            ],
          },
        },
      ],
    });

    const message = assistantToolMessage([
      { id: "call_first", name: "echo_a" },
      { id: "call_second", name: "echo_b" },
    ]);
    collector.applyToMessage(message);

    expect(message.content[0]).toMatchObject({
      id: "call_first",
      thoughtSignature: "sig-parallel-0",
    });
    expect(message.content[1]).not.toHaveProperty("thoughtSignature");
    expect(collector.signatures().get("call_first")).toBe("sig-parallel-0");
  });

  it("captures non-streaming choices[].message.tool_calls[] and message-level extra_content", () => {
    const perCallCollector = createGoogleThoughtSignatureCollector();
    perCallCollector.observe({
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            tool_calls: [
              {
                id: "call_ns_1",
                type: "function",
                function: { name: "firstmate_echo", arguments: '{"text":"OK"}' },
                extra_content: { google: { thought_signature: "sig-nonstream-call" } },
              },
              {
                id: "call_ns_2",
                type: "function",
                function: { name: "firstmate_echo", arguments: '{"text":"OK"}' },
              },
            ],
          },
        },
      ],
    });
    const perCallMessage = assistantToolMessage([
      { id: "call_ns_1", name: "firstmate_echo" },
      { id: "call_ns_2", name: "firstmate_echo" },
    ]);
    perCallCollector.applyToMessage(perCallMessage);
    expect(perCallMessage.content[0]).toMatchObject({ thoughtSignature: "sig-nonstream-call" });
    expect(perCallMessage.content[1]).not.toHaveProperty("thoughtSignature");

    const messageLevelCollector = createGoogleThoughtSignatureCollector();
    messageLevelCollector.observe({
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            extra_content: { google: { thought_signature: "sig-nonstream-msg" } },
            tool_calls: [
              {
                id: "call_ns_msg",
                type: "function",
                function: { name: "firstmate_echo", arguments: '{"text":"OK"}' },
              },
            ],
          },
        },
      ],
    });
    const msgLevelMessage = assistantToolMessage([{ id: "call_ns_msg", name: "firstmate_echo" }]);
    messageLevelCollector.applyToMessage(msgLevelMessage);
    expect(msgLevelMessage.content[0]).toMatchObject({ thoughtSignature: "sig-nonstream-msg" });
    expect(readGoogleThoughtSignature({ google: { thought_signature: "sig-nonstream-msg" } })).toBe(
      "sig-nonstream-msg",
    );
  });
});

describe("attachGoogleThoughtSignatures outbound replay", () => {
  const model = {
    provider: "firstmate-custom",
    api: "openai-completions" as const,
    id: "google/gemini-4-neon",
  };

  it("re-attaches captured signatures, preserves existing extra_content keys, and does not mutate non-matching messages", () => {
    const userMessage = { role: "user", content: "Run check" };
    const plainAssistant = { role: "assistant", content: "No tools here." };
    const toolAssistant = {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "echo_a", arguments: '{"text":"OK"}' },
          extra_content: { custom_vendor: "keep", google: { keep_flag: true } },
        },
        {
          id: "call_2",
          type: "function",
          function: { name: "echo_b", arguments: '{"text":"OK"}' },
        },
      ],
    };
    const body: Record<string, unknown> = {
      model: model.id,
      messages: [userMessage, plainAssistant, toolAssistant],
    };
    const contextMessages: Message[] = [
      assistantToolMessage([
        { id: "call_1", name: "echo_a", thoughtSignature: "sig-captured-1" },
        { id: "call_2", name: "echo_b" },
      ]),
    ];

    attachGoogleThoughtSignatures(body, contextMessages, model, { fallbackMissing: true });

    const messages = body.messages as Record<string, unknown>[];
    expect(messages[0]).toBe(userMessage);
    expect(messages[1]).toBe(plainAssistant);
    // Original object untouched; new cloned assistant message carries preserved extra_content + signature.
    expect(toolAssistant.tool_calls[0]?.extra_content).toEqual({
      custom_vendor: "keep",
      google: { keep_flag: true },
    });
    const replayedCalls = (messages[2] as { tool_calls: Record<string, unknown>[] }).tool_calls;
    expect(replayedCalls[0]?.extra_content).toEqual({
      custom_vendor: "keep",
      google: { keep_flag: true, thought_signature: "sig-captured-1" },
    });
    // Parallel sibling stays untouched when the turn already carries a real captured signature.
    expect(replayedCalls[1]).not.toHaveProperty("extra_content");
  });

  it("injects skip_thought_signature_validator only on Google hosts for uncaptured or cross-provider turns", () => {
    const crossProviderContext: Message[] = [
      assistantToolMessage(
        [{ id: "call_foreign", name: "echo_a", thoughtSignature: "foreign-model-sig" }],
        { provider: "anthropic", api: "anthropic-messages", model: "claude-opus-4-8" },
      ),
    ];
    const legacyOpenRouterContext: Message[] = [
      assistantToolMessage([
        {
          id: "call_or",
          name: "echo_a",
          thoughtSignature: JSON.stringify({
            type: "reasoning.encrypted",
            id: "rs_1",
            data: "opaque-openrouter",
          }),
        },
      ]),
    ];

    const googleBody: Record<string, unknown> = {
      messages: [
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_foreign", type: "function", function: { name: "echo_a" } }],
        },
      ],
    };
    attachGoogleThoughtSignatures(googleBody, crossProviderContext, model, {
      fallbackMissing: true,
    });
    expect(
      (googleBody.messages as { tool_calls: { extra_content?: unknown }[] }[])[0]?.tool_calls[0]
        ?.extra_content,
    ).toEqual({ google: { thought_signature: GOOGLE_SKIP_THOUGHT_SIGNATURE } });

    const nonGoogleBody: Record<string, unknown> = {
      messages: [
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_or", type: "function", function: { name: "echo_a" } }],
        },
      ],
    };
    attachGoogleThoughtSignatures(nonGoogleBody, legacyOpenRouterContext, model, {
      fallbackMissing: false,
    });
    expect(
      (nonGoogleBody.messages as { tool_calls: { extra_content?: unknown }[] }[])[0]?.tool_calls[0],
    ).not.toHaveProperty("extra_content");
    expect(JSON.stringify(nonGoogleBody)).not.toContain("thought_signature");
    expect(JSON.stringify(nonGoogleBody)).not.toContain("extra_content");
  });
});

describe("Save checkCustomApiModel with Vertex AI / Gemini thought_signature", () => {
  it("passes Save's firstmate_echo check and picture check against a strict Vertex gateway", async () => {
    for (const [model, placement] of [
      ["google/gemini-3-flash-preview", "tool-call"],
      ["google/gemini-4-hydrogen", "tool-call-split"],
      ["google/gemini-4-neon", "delta-level"],
    ] as const) {
      const lab = await vertexGateway({ placement });
      const proof = await checkCustomApiModel(candidate(lab.baseUrl, model));
      expect(proof.readsPictures).toBe(true);
      expect(lab.refusals).toEqual([]);
      const chatRequests = lab.requests.filter(({ path }) => path.endsWith("/chat/completions"));
      // 1: firstmate_echo call, 2: echo answer, 3: picture check replaying firstmate_echo.
      expect(chatRequests).toHaveLength(3);
      const expectedSig = lab.issued.get("call_vertex_1_0");
      expect(expectedSig).toBeTruthy();
      for (const followUp of chatRequests.slice(1)) {
        const turns = replayedVertexToolTurns(followUp.body);
        expect(turns).toHaveLength(1);
        expect(turns[0]?.tool_calls?.[0]?.extra_content).toEqual({
          google: { thought_signature: expectedSig },
        });
      }
    }
  });

  it("adds no extra_content or thought_signature for a plain non-Google server", async () => {
    const plain = await vertexGateway({ noThoughtSignature: true });
    await checkCustomApiModel(candidate(plain.baseUrl, "gpt-5"));
    for (const { body } of plain.requests) {
      expect(JSON.stringify(body)).not.toContain("extra_content");
      expect(JSON.stringify(body)).not.toContain("thought_signature");
    }
  });

  it("refuses a server that echoes the API key inside extra_content.google.thought_signature", async () => {
    const secret = "lab-key-not-a-real-key-0123456789";
    const leaky = await vertexGateway({
      signatureFor: () => `prefix-${secret}-suffix`,
    });
    await expect(checkCustomApiModel(candidate(leaky.baseUrl))).rejects.toMatchObject({
      category: "incompatible",
    });
  });

  it("attaches skip_thought_signature_validator for uncaptured history ONLY on Google hosts", async () => {
    for (const [hostname, expectFallback] of [
      ["aiplatform.googleapis.com", true],
      ["us-central1-aiplatform.googleapis.com", true],
      ["generativelanguage.googleapis.com", true],
      ["api.openai.com", false],
      ["openrouter.ai", false],
      ["127.0.0.1", false],
    ] as const) {
      const sentBodies: Record<string, unknown>[] = [];
      const transport: CustomApiTransport = {
        hostname,
        request: async (_op, body) => {
          sentBodies.push(JSON.parse(body ?? "{}") as Record<string, unknown>);
          return new Response(customChatText("OK"), {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          });
        },
        assertSafeOutput: () => undefined,
        close: () => undefined,
      };
      const context = normalizeContext({
        systemPrompt: "Test system",
        tools: [
          {
            name: "firstmate_echo",
            description: "Echo",
            parameters: {
              type: "object",
              properties: { text: { type: "string" } },
              required: ["text"],
            },
          },
        ],
        messages: [
          { role: "user", content: "Run tool", timestamp: 0 },
          // Uncaptured assistant tool call (no thoughtSignature, e.g. loaded from an older session).
          assistantToolMessage([{ id: "call_legacy_1", name: "firstmate_echo" }]),
          {
            role: "toolResult",
            toolCallId: "call_legacy_1",
            toolName: "firstmate_echo",
            content: [{ type: "text", text: "OK" }],
            isError: false,
            timestamp: 1,
          },
        ],
      });
      await generateCustomApi(transport, {
        protocol: "openai-completions",
        model: "google/gemini-4-neon",
        limits: { context: 1_048_576, output: 65_536 },
        storage: { kind: "no-store" },
        context,
      });
      expect(sentBodies).toHaveLength(1);
      const turns = replayedVertexToolTurns(sentBodies[0] ?? {});
      expect(turns).toHaveLength(1);
      if (expectFallback) {
        expect(turns[0]?.tool_calls?.[0]?.extra_content).toEqual({
          google: { thought_signature: GOOGLE_SKIP_THOUGHT_SIGNATURE },
        });
      } else {
        expect(turns[0]?.tool_calls?.[0]).not.toHaveProperty("extra_content");
        expect(JSON.stringify(sentBodies[0])).not.toContain("thought_signature");
      }
    }
  });
});
