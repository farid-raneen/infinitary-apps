import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AntigravityEnterpriseConfig } from "@shared/antigravity";
import { runAntigravityMultiAccount } from "@shared/providers";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { AgyScenario } from "../../../tests/helpers/agyStandIn";
import { firstmateTools } from "../../../tests/helpers/firstmateTools";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { seatSessionSpec } from "../orchestrator/seat";
import { appPathsFor } from "../paths";
import { buildFirstmateSystemPrompt } from "../pi/piResources";
import { pageToolAnswers, READ_MORE_TOOL_NAME } from "../session/answerPages";
import type { ModelSession, SessionEvent, SessionResume, SessionSpec } from "../session/session";
import { type BoundTool, boundTool } from "../session/tools";
import { readSession, sessionAssistantLines, sessionToolCalls } from "../storage/sessionReader";
import { antigravityTokenFile } from "./antigravityFolder";
import { ANTIGRAVITY_SEAT_AGENT } from "./antigravityHomes";
import {
  ANTIGRAVITY_CONTROL_PROFILE,
  ANTIGRAVITY_TOOL_ANSWER_WHOLE,
  ANTIGRAVITY_WINDOWS_SHELL,
  ANTIGRAVITY_WORDS,
} from "./antigravitySession";
import { createAntigravitySessionFactory } from "./session";

const STAND_IN = join(import.meta.dirname, "../../../tests/helpers/agyStandIn.ts");
const GEMINI = { provider: "google-antigravity", id: "gemini-3-pro" };
const SERVED = { text: "The captain prefers concise summaries.", sha: "served-enterprise-1" };
const USAGE = { inputTokens: 900, outputTokens: 35 };

const open: ModelSession[] = [];
afterEach(async () => {
  runAntigravityMultiAccount(true);
  for (const session of open.splice(0)) {
    session.dispose();
    await session.closed();
  }
});

const noteTool = boundTool({
  name: "note_progress",
  label: "Note progress",
  description: "Record one note for the captain.",
  parameters: Type.Object({ text: Type.String() }),
  run: ({ text }) => ({ text: `Recorded: ${text}` }),
});

function setUpSeat(
  scenario: AgyScenario,
  options: {
    enterprise?: AntigravityEnterpriseConfig;
    isEnterprise?: boolean;
    tools?: readonly BoundTool[];
    platform?: NodeJS.Platform;
  } = {},
) {
  // Exercise the shipped one-account path on agy's own sign-in so `linkAgyOwnSignIn` links from `tokenEnv`.
  runAntigravityMultiAccount(false);
  const root = scratchDir("infinitary-agy-seat-");
  const paths = appPathsFor(join(root, "app-data"));
  mkdirSync(paths.firstmateHomeDir, { recursive: true });

  const personalHome = join(root, "personal-home");
  const enterpriseProfileHome = join(personalHome, ".gemini-profiles", "raneen");
  const enterpriseWorkDir = join(root, "enterprise-workdir");
  mkdirSync(join(personalHome, ".gemini", "antigravity-cli"), { recursive: true });
  mkdirSync(join(enterpriseProfileHome, ".gemini", "antigravity-cli"), { recursive: true });
  mkdirSync(enterpriseWorkDir, { recursive: true });
  writeFileSync(
    antigravityTokenFile(join(personalHome, ".gemini")),
    "PERSONAL-CONSUMER-TOKEN-DO-NOT-USE",
  );
  writeFileSync(antigravityTokenFile(join(enterpriseProfileHome, ".gemini")), "ENTERPRISE-TOKEN");

  // Put a project AGENTS.md inside firstmateHomeDir to prove the First Mate seat never loads crewmate project files.
  writeFileSync(join(paths.firstmateHomeDir, "AGENTS.md"), "CREWMATE_PROJECT_INSTRUCTIONS_LEAK");

  const scenarioPath = join(root, "scenario.json");
  const logPath = join(root, "agy-log.jsonl");
  writeFileSync(
    scenarioPath,
    JSON.stringify({
      version: "1.5.26",
      askTools: true,
      tier: "Gemini Enterprise",
      thoughtLevels: ["low", "medium", "high"],
      ...scenario,
    }),
  );

  const enterpriseConfig: AntigravityEnterpriseConfig | undefined =
    options.isEnterprise === false
      ? undefined
      : (options.enterprise ?? {
          project: "gemini-enterprise-subscription",
          location: "global",
          profile: "raneen",
          profileHome: enterpriseProfileHome,
          workDir: enterpriseWorkDir,
        });

  const tiers: { accountId: string; tier: string }[] = [];
  const factory = createAntigravitySessionFactory({
    clientVersion: "9.9.9-test",
    cancelGraceMs: 2_000,
    seatHome: paths.firstmateAntigravityDir,
    home: personalHome,
    env: () => ({ HOME: personalHome, PATH: process.env.PATH ?? "/usr/bin:/bin" }),
    accountEnterprise: () => enterpriseConfig,
    isEnterpriseAccount: () => options.isEnterprise ?? true,
    onTier: (accountId, tier) => tiers.push({ accountId, tier }),
    ...(options.platform ? { platform: options.platform } : {}),
    launch: () => ({ command: process.execPath, args: [STAND_IN, scenarioPath, logPath] }),
  });

  const tools = pageToolAnswers(
    options.tools ?? [noteTool],
    factory.controlProfile.toolAnswerWhole,
  );
  const spec: SessionSpec = seatSessionSpec({
    paths,
    binding: { backend: "antigravity", accountId: "acct_agy_ent" },
    model: GEMINI,
    tools,
    commands: [],
    instructions: SERVED,
  });

  const events: SessionEvent[] = [];
  const start = async (resume?: SessionResume) => {
    const session = await factory.open(
      resume && spec.shape.turns === "rolling"
        ? { ...spec, shape: { ...spec.shape, record: { ...spec.shape.record, resume } } }
        : spec,
    );
    open.push(session);
    session.subscribe((event) => events.push(event));
    return session;
  };

  const log = () =>
    existsSync(logPath)
      ? readFileSync(logPath, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>)
      : [];

  return {
    factory,
    paths,
    personalHome,
    enterpriseProfileHome,
    enterpriseWorkDir,
    events,
    tiers,
    start,
    log,
  };
}

describe("First Mate seat on Gemini Enterprise Antigravity", () => {
  it("exposes native steer and 9,000-byte toolAnswerWhole on the home seat factory", () => {
    const run = setUpSeat({ turns: [] });
    expect(run.factory.controlProfile).toEqual(ANTIGRAVITY_CONTROL_PROFILE);
    expect(run.factory.controlProfile.steer).toBe("native");
    expect(run.factory.controlProfile.toolAnswerWhole).toBe(ANTIGRAVITY_TOOL_ANSWER_WHOLE);
  });

  it("refuses consumer Antigravity accounts before spawning agy", async () => {
    const run = setUpSeat({ turns: [] }, { isEnterprise: false });
    await expect(run.start()).rejects.toThrow(ANTIGRAVITY_WORDS.enterpriseOnly);
    expect(run.log()).toEqual([]);
  });

  it("refuses the First Mate seat when agy live-reports a consumer personal plan tier", async () => {
    const run = setUpSeat({
      tier: "Google AI Pro",
      turns: [[{ say: "Should never run." }, { usage: USAGE }]],
    });
    await expect(run.start()).rejects.toThrow(ANTIGRAVITY_WORDS.enterpriseOnly);
    expect(run.tiers).toEqual([{ accountId: "acct_agy_ent", tier: "Google AI Pro" }]);
  });

  it("launches the custom First Mate agent with Mise workDir, GCP env, isolated token, First Mate instructions & MCP tools, and no crewHooks", async () => {
    const fmTools = await firstmateTools();
    const bigText = "A".repeat(12_500);
    const bigTool = boundTool({
      name: "read_large_record",
      label: "Read large record",
      description: "Returns a large record to verify First Mate paging.",
      parameters: Type.Object({}),
      run: () => ({ text: bigText }),
    });
    const run = setUpSeat(
      {
        turns: [
          [
            { think: "Checking tools." },
            { tool: { name: "note_progress", args: { text: "Enterprise ready" } } },
            { tool: { name: "read_large_record", args: {} } },
            { say: "Standing by on Gemini Enterprise." },
            { usage: USAGE },
          ],
        ],
      },
      { tools: [...fmTools, noteTool, bigTool], platform: "linux" },
    );

    const session = await run.start();
    await session.prompt("Status report, please.");

    const started = run.log().find((entry) => entry.started) as {
      started: {
        geminiDir: string;
        agent: string;
      };
      agentPrompt: string;
      mcpConfig: { mcpServers: Record<string, unknown> };
      hooksPresent: boolean;
      cwd: string;
      googleCloudProject: string;
      googleCloudLocation: string;
      agyProfile: string;
      home: string;
      tokenLink: string;
    };
    expect(started.started.geminiDir).toBe(run.paths.firstmateAntigravityDir);
    expect(started.started.agent).toBe(ANTIGRAVITY_SEAT_AGENT);
    expect(started.hooksPresent).toBe(false);
    expect(started.cwd).toBe(run.enterpriseWorkDir);
    expect(started.googleCloudProject).toBe("gemini-enterprise-subscription");
    expect(started.googleCloudLocation).toBe("global");
    expect(started.agyProfile).toBe("raneen");
    expect(started.home).toBe(run.enterpriseProfileHome);
    // Token link points to Enterprise profile, NEVER personal home!
    expect(started.tokenLink).toBe(
      antigravityTokenFile(join(run.enterpriseProfileHome, ".gemini")),
    );
    expect(readFileSync(antigravityTokenFile(run.paths.firstmateAntigravityDir), "utf8")).toBe(
      "ENTERPRISE-TOKEN",
    );

    // Custom agent frontmatter & base First Mate prompt:
    expect(started.agentPrompt).toContain("excludeDefaultComponents: true");
    expect(started.agentPrompt).toContain("inheritCustomizations: false");
    expect(started.agentPrompt).toContain("inheritMcp: true");
    expect(started.agentPrompt).toContain(buildFirstmateSystemPrompt("antigravity"));
    expect(Object.keys(started.mcpConfig.mcpServers)).toEqual(["infinitary"]);

    // session/new receives firstmateHomeDir as ACP cwd and empty inline mcpServers (since mcp_config.json holds it):
    const sessionNew = run.log().find((entry) => entry.method === "session/new") as {
      params: { cwd: string; mcpServers: unknown[] };
    };
    expect(sessionNew.params.cwd).toBe(run.paths.firstmateHomeDir);
    expect(sessionNew.params.mcpServers).toEqual([]);

    // First user prompt carries served instructions + field guide, and NO crewmate project files or Windows shell guide:
    const firstPrompt = run.log().find((entry) => entry.method === "session/prompt") as {
      params: { prompt: { text: string }[] };
    };
    const combinedPrompt = firstPrompt.params.prompt.map((b) => b.text).join("\n");
    expect(combinedPrompt).toContain(SERVED.text);
    expect(combinedPrompt).toContain("Status report, please.");
    expect(combinedPrompt).not.toContain("CREWMATE_PROJECT_INSTRUCTIONS_LEAK");
    expect(combinedPrompt).not.toContain(ANTIGRAVITY_WINDOWS_SHELL);

    // Large tool answer was paged below 9,000 bytes so agy never clips its middle:
    const toolResults = run
      .log()
      .filter((entry) => entry.toolResult)
      .map((entry) => (entry.toolResult as { content: { text: string }[] }).content[0]?.text ?? "");
    expect(toolResults[0]).toBe("Recorded: Enterprise ready");
    expect(toolResults[1]?.length).toBeLessThanOrEqual(ANTIGRAVITY_TOOL_ANSWER_WHOLE);
    expect(toolResults[1]).toContain(READ_MORE_TOOL_NAME);

    // Rolling Pi-dialect transcript persisted cleanly:
    const resume = session.resume();
    expect(resume).toEqual({
      backend: "antigravity",
      sessionId: expect.stringMatching(/^standin-/),
    });
    const recordFile = join(run.paths.firstmateSessionsDir, `${session.sessionId}.jsonl`);
    const read = readSession(recordFile);
    expect(read.dialect).toBe("pi");
    expect(sessionAssistantLines(read.text, "pi").flatMap((line) => line.texts)).toEqual([
      "Standing by on Gemini Enterprise.",
    ]);
    expect(sessionToolCalls(read.text, "pi").map((c) => c.name)).toEqual([
      "note_progress",
      "read_large_record",
    ]);
  });

  it("refuses the seat handshake when agy tries to call an MCP tool before a turn runs", async () => {
    const run = setUpSeat({
      configCall: { name: "note_progress", args: { text: "premature" } },
      turns: [],
    });
    await expect(run.start()).rejects.toThrow(ANTIGRAVITY_WORDS.notIsolated);
    const premature = run.log().find((entry) => entry.configCallResult) as {
      configCallResult: { isError?: boolean };
    };
    expect(premature.configCallResult.isError).toBe(true);
  });

  it("delivers mid-turn native steers, applies per-turn thinking levels, and resumes conversations", async () => {
    const run = setUpSeat({
      resume: true,
      turns: [
        [
          { say: "Working on first part. " },
          { usage: { inputTokens: 400, outputTokens: 20 } },
          { wait: "steer" },
        ],
        [
          { say: "Included your mid-turn steer." },
          { usage: { inputTokens: 500, outputTokens: 30 } },
        ],
        [{ say: "Resumed conversation turn." }, { usage: USAGE }],
      ],
    });

    const session = await run.start();
    session.setThinkingLevel("high");
    let steered = false;
    session.subscribe((event) => {
      if (!steered && event.type === "assistant_delta") {
        steered = true;
        void session.steer("Also check the harbour schedule.");
      }
    });
    await session.prompt("Start morning review.");

    expect(session.takeUndeliveredSteers()).toEqual([]);
    expect(run.events).toContainEqual(
      expect.objectContaining({
        type: "turn_end",
        usage: expect.objectContaining({
          input: 900,
          output: 50,
        }),
      }),
    );

    const savedResume = session.resume();
    if (!savedResume) throw new Error("expected session resume token");
    session.dispose();
    await session.closed();

    // Reopen via session/resume and switch thinking level back to operational low:
    const resumed = await run.start(savedResume);
    resumed.setThinkingLevel("low");
    await resumed.prompt("Continue.");

    const methods = run
      .log()
      .map((entry) => entry.method)
      .filter(Boolean);
    expect(methods).toContain("session/resume");
    const thinkingSets = run
      .log()
      .filter(
        (entry) =>
          entry.method === "session/set_config_option" &&
          (entry.params as { configId?: string }).configId === "thinking",
      )
      .map((entry) => (entry.params as { value?: string }).value);
    expect(thinkingSets).toContain("high");
    expect(thinkingSets).toContain("low");
  });

  it("never injects crewmate Windows PowerShell instructions into a Windows First Mate seat", async () => {
    const run = setUpSeat(
      {
        turns: [[{ say: "Windows seat ready." }, { usage: USAGE }]],
      },
      { platform: "win32" },
    );
    const session = await run.start();
    await session.prompt("Check Windows seat.");
    const firstPrompt = run.log().find((entry) => entry.method === "session/prompt") as {
      params: { prompt: { text: string }[] };
    };
    const combinedPrompt = firstPrompt.params.prompt.map((b) => b.text).join("\n");
    expect(combinedPrompt).not.toContain(ANTIGRAVITY_WINDOWS_SHELL);
    expect(readFileSync(antigravityTokenFile(run.paths.firstmateAntigravityDir), "utf8")).toBe(
      "ENTERPRISE-TOKEN",
    );
  });

  it("refuses and stops the program when agy attempts a built-in coding tool on the First Mate seat", async () => {
    const run = setUpSeat({
      turns: [
        [
          { shell: { command: "rm -rf /tmp/nope", output: "blocked" } },
          { say: "Should not finish." },
          { usage: USAGE },
        ],
      ],
    });
    const session = await run.start();
    await session.prompt("Hello");
    expect(run.events).toContainEqual(
      expect.objectContaining({
        type: "turn_failed",
        error: ANTIGRAVITY_WORDS.notIsolated,
      }),
    );
  });
});
