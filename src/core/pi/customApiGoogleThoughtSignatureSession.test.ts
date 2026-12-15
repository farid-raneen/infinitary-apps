import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import {
  replayedVertexToolTurns,
  startVertexOpenAiGateway,
  type VertexOpenAiGateway,
} from "../../../tests/helpers/vertexOpenAiGateway";
import type { SessionEvent } from "../session/session";
import { boundTool } from "../session/tools";
import { input, vault } from "./customApiAccountsFixture";
import { GOOGLE_SKIP_THOUGHT_SIGNATURE } from "./customApiGoogleThoughtSignature";
import { customPiModel } from "./customApiModels";
import { customApiStream } from "./customApiStream";
import { createCustomApiTransport } from "./customApiTransport";
import { createModelRuntime } from "./modelRuntime";
import { createPiSessionFactory } from "./session";

const gateways: VertexOpenAiGateway[] = [];
afterEach(async () => {
  await Promise.all(gateways.splice(0).map((gateway) => gateway.close()));
});

describe("Vertex AI / Gemini rolling session with thought_signature replay", () => {
  it("preserves single and parallel tool_call thought_signatures across turns and persisted session reload", async () => {
    let promptCalls = 0;
    const lab = await startVertexOpenAiGateway({
      reply: (body) => {
        const last = body.messages?.at(-1);
        if (last?.role === "tool") return { text: "Done." };
        promptCalls += 1;
        return promptCalls === 1
          ? {
              calls: [
                { name: "session_echo", args: JSON.stringify({ text: "first-a" }) },
                { name: "session_echo", args: JSON.stringify({ text: "first-b" }) },
              ],
            }
          : { call: { name: "session_echo", args: JSON.stringify({ text: "after-reopen" }) } };
      },
    });
    gateways.push(lab);
    const world = vault();
    const draft = world.vault.customPrepare({
      ...input(lab.baseUrl, "openai-completions"),
      models: [{ id: "google/gemini-4-neon", context: 1_048_576, output: 65_536 }],
    });
    await world.vault.customCheck(draft.draftId ?? "", "google/gemini-4-neon");
    const account = await world.vault.customSave(draft.draftId ?? "", false);
    const runtime = await world.vault.runtimeFor(account.id);
    const factory = createPiSessionFactory({ agentDir: join(world.paths.userData, "agent") });
    const echoed: string[] = [];
    const open = (resume?: ReturnType<Awaited<ReturnType<typeof factory.open>>["resume"]>) =>
      factory.open({
        machine: "local",
        owner: "synthetic-session",
        cwd: world.paths.userData,
        binding: { backend: "pi", accountId: account.id, runtime },
        model: { provider: account.providerId, id: "google/gemini-4-neon" },
        thinking: { level: "off" },
        instructions: { base: "Synthetic Vertex session instruction" },
        builtins: "none",
        tools: [
          boundTool({
            name: "session_echo",
            label: "Synthetic echo",
            description: "Echo a synthetic value in memory",
            parameters: Type.Object({ text: Type.String() }),
            run: ({ text }) => {
              echoed.push(text);
              return { text };
            },
          }),
        ],
        shape: {
          turns: "rolling",
          record: { dir: join(world.paths.userData, "sessions"), ...(resume ? { resume } : {}) },
        },
      });

    const events: SessionEvent[] = [];
    const checkRequests = lab.requests.length;
    const checkRefusals = lab.refusals.length;
    const session = await open();
    session.subscribe((event) => events.push(event));
    await session.prompt("Run parallel tool work");
    const resume = session.resume();
    session.dispose();
    await session.closed();

    const reopened = await open(resume);
    reopened.subscribe((event) => events.push(event));
    try {
      await reopened.prompt("Run tool work after reopening");
      expect(echoed).toEqual(["first-a", "first-b", "after-reopen"]);
      expect(events.filter((event) => event.type === "turn_failed")).toEqual([]);
      expect(lab.refusals.slice(checkRefusals)).toEqual([]);

      const work = lab.requests
        .slice(checkRequests)
        .map(({ body }) => replayedVertexToolTurns(body));
      // 0: turn 1 call, 1: turn 1 after tools, 2: turn 2 call (reopened), 3: turn 2 after tool.
      expect(work).toHaveLength(4);
      const issuedEntries = [...lab.issued.entries()].slice(-2);
      const [firstId, firstSig] = issuedEntries[0] ?? [];
      const [secondId, secondSig] = issuedEntries[1] ?? [];
      expect(firstId).toBeTruthy();
      expect(firstSig).toBeTruthy();
      expect(secondId).toBeTruthy();
      expect(secondSig).toBeTruthy();

      // Turn 1 follow-up replays exact captured signature on parallel tool_calls[0] and leaves [1] untouched.
      expect(work[1]).toHaveLength(1);
      expect(work[1]?.[0]?.tool_calls?.[0]?.extra_content).toEqual({
        google: { thought_signature: firstSig },
      });
      expect(work[1]?.[0]?.tool_calls?.[1]).not.toHaveProperty("extra_content");

      // Reopened Turn 2 replays persisted Turn 1 signature from disk, then Turn 2's fresh signature too.
      expect(work[2]).toHaveLength(1);
      expect(work[2]?.[0]?.tool_calls?.[0]?.extra_content).toEqual({
        google: { thought_signature: firstSig },
      });
      expect(work[3]).toHaveLength(2);
      expect(work[3]?.[0]?.tool_calls?.[0]?.extra_content).toEqual({
        google: { thought_signature: firstSig },
      });
      expect(work[3]?.[1]?.tool_calls?.[0]?.extra_content).toEqual({
        google: { thought_signature: secondSig },
      });
    } finally {
      reopened.dispose();
      await reopened.closed();
    }
  });

  it("falls back to skip_thought_signature_validator on a Google host when a reloaded session lacks saved signatures", async () => {
    const lab = await startVertexOpenAiGateway({
      reply: (body) => {
        const last = body.messages?.at(-1);
        return last?.role === "tool"
          ? { text: "Done." }
          : { call: { name: "session_echo", args: JSON.stringify({ text: "reloaded" }) } };
      },
    });
    gateways.push(lab);
    const world = vault();
    const providerId = "fm-custom-vertex-fallback";
    const modelId = "google/gemini-3-flash-preview";
    const limits = { context: 1_048_576, output: 65_536 };
    const localTransport = createCustomApiTransport({
      baseUrl: lab.baseUrl,
      mode: "local",
      credential: { kind: "bearer", key: "lab-key-not-a-real-key-0123456789" },
      generation: "turn",
    });
    // Simulate a Google Vertex AI host transport routing to our strict mock gateway.
    const googleHostTransport = {
      ...localTransport,
      hostname: "us-central1-aiplatform.googleapis.com",
    };
    const runtime = await createModelRuntime({
      authPath: join(world.paths.userData, "vertex-auth.json"),
      modelsPath: join(world.paths.userData, "vertex-models.json"),
      connectionProvider: providerId,
    });
    runtime.getAuth = async () => ({
      auth: { apiKey: "firstmate-custom-availability-only" },
      source: "connection availability",
    });
    runtime.registerProvider(providerId, {
      api: "openai-completions",
      baseUrl: "https://us-central1-aiplatform.googleapis.com/v1/endpoints/openapi",
      apiKey: "firstmate-custom-availability-only",
      streamSimple: customApiStream(async () => ({
        transport: googleHostTransport,
        release: () => undefined,
        generation: {
          protocol: "openai-completions",
          model: modelId,
          limits,
          storage: { kind: "no-store" },
        },
      })),
      models: [
        customPiModel({
          protocol: "openai-completions",
          provider: providerId,
          model: modelId,
          limits,
        }),
      ],
    });

    const sessionsDir = join(world.paths.userData, "sessions");
    const factory = createPiSessionFactory({ agentDir: join(world.paths.userData, "agent") });
    const open = (resume?: ReturnType<Awaited<ReturnType<typeof factory.open>>["resume"]>) =>
      factory.open({
        machine: "local",
        owner: "synthetic-session",
        cwd: world.paths.userData,
        binding: { backend: "pi", accountId: providerId, runtime },
        model: { provider: providerId, id: modelId },
        thinking: { level: "off" },
        instructions: { base: "Synthetic Vertex fallback session" },
        builtins: "none",
        tools: [
          boundTool({
            name: "session_echo",
            label: "Synthetic echo",
            description: "Echo a synthetic value in memory",
            parameters: Type.Object({ text: Type.String() }),
            run: ({ text }) => ({ text }),
          }),
        ],
        shape: {
          turns: "rolling",
          record: { dir: sessionsDir, ...(resume ? { resume } : {}) },
        },
      });

    const events: SessionEvent[] = [];
    const session = await open();
    session.subscribe((event) => events.push(event));
    await session.prompt("First turn before restart");
    const resume = session.resume();
    session.dispose();
    await session.closed();

    // Strip saved thoughtSignature from disk to simulate a legacy session saved before this fix.
    for (const file of readdirSync(sessionsDir).filter((name) => name.endsWith(".jsonl"))) {
      const fullPath = join(sessionsDir, file);
      const stripped = readFileSync(fullPath, "utf8")
        .split("\n")
        .map((line) => {
          if (!line.trim()) return line;
          const parsed = JSON.parse(line) as {
            message?: { content?: Array<{ thoughtSignature?: string }> };
          };
          if (Array.isArray(parsed.message?.content)) {
            for (const block of parsed.message.content) delete block.thoughtSignature;
          }
          return JSON.stringify(parsed);
        })
        .join("\n");
      writeFileSync(fullPath, stripped, "utf8");
    }

    const beforeReopen = lab.requests.length;
    const reopened = await open(resume);
    reopened.subscribe((event) => events.push(event));
    try {
      await reopened.prompt("Second turn after restart");
      expect(events.filter((event) => event.type === "turn_failed")).toEqual([]);
      expect(lab.refusals).toEqual([]);
      const afterReopen = lab.requests
        .slice(beforeReopen)
        .map(({ body }) => replayedVertexToolTurns(body));
      expect(afterReopen).toHaveLength(2);
      // Reloaded legacy turn without saved signature falls back to skip_thought_signature_validator.
      expect(afterReopen[0]?.[0]?.tool_calls?.[0]?.extra_content).toEqual({
        google: { thought_signature: GOOGLE_SKIP_THOUGHT_SIGNATURE },
      });
      // Fresh Turn 2 call still carries its exact captured signature alongside the legacy fallback.
      const freshSig = [...lab.issued.values()].at(-1);
      expect(freshSig).toBeTruthy();
      expect(afterReopen[1]?.[0]?.tool_calls?.[0]?.extra_content).toEqual({
        google: { thought_signature: GOOGLE_SKIP_THOUGHT_SIGNATURE },
      });
      expect(afterReopen[1]?.[1]?.tool_calls?.[0]?.extra_content).toEqual({
        google: { thought_signature: freshSig },
      });
    } finally {
      reopened.dispose();
      await reopened.closed();
      localTransport.close();
    }
  });
});
