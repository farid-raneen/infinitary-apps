import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ANTIGRAVITY_PROVIDER_ID } from "@shared/antigravity";
import type { WorkShape } from "@shared/routingPolicy";
import { describe, expect, it } from "vitest";
import type { AgyScenario } from "../../../tests/helpers/agyStandIn";
import { codingSpec } from "../../../tests/helpers/codingSession";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { type AccountBackend, statusFromHealth } from "../accounts/accountBackend";
import { appPathsFor } from "../paths";
import { AccountVault } from "../pi/accountVault";
import type { QuotaService } from "../quota/quotaService";
import { recordCutOff } from "../quota/spentAllowance";
import { AccountSelector } from "../routing/accountRouter";
import { Router } from "../routing/router";
import { SessionBinder } from "../session/binding";
import type { SessionEvent } from "../session/session";
import { openInMemoryDatabase } from "../storage/db";
import { DecisionStore } from "../storage/decisionStore";
import { SettingsStore } from "../storage/settingsStore";
import { writeAntigravityFolder } from "./antigravityFolder";
import { AntigravityHome } from "./antigravityHome";
import { antigravityAvailableModels } from "./antigravityModels";
import { ANTIGRAVITY_WORDS } from "./antigravitySession";
import { AntigravityAllowance, type UsageRead } from "./antigravityUsage";
import { parseGeminiLimits, parseUsageReport } from "./usageReport";

/**
 * Intent: INF-7957's approved plan restores Antigravity crewmates "so saved
 * accounts come back", and its review asked that a restored account take
 * routed work and that a sign-in the program refuses on reopening a
 * conversation withhold the account from routing and allowance reads.
 * INF-8117: a new account's first turn runs on the model it offers before
 * any session has named the program's list. The vault, router, account
 * selector, binder and the host's Antigravity wiring are the app's own; the
 * program is the scripted stand-in (`tests/helpers/agyStandIn.ts`), and the
 * account's sign-in check answers healthy, as the installed program would.
 */

const STAND_IN = join(import.meta.dirname, "../../../tests/helpers/agyStandIn.ts");
const SAVED_ID = "acct_agy_saved";
const UNCLEAR: WorkShape = { kind: "unclear", kind_source: "none" };

/**
 * The installed program's own answer to `session/new` on a Google AI plan,
 * read from `agy acp`, its conversation id replaced and its plan tier left out.
 */
const PROGRAM_ANSWER = JSON.parse(
  readFileSync("tests/fixtures/antigravity/session-new.json", "utf8"),
) as {
  configOptions: {
    category: string;
    currentValue: string;
    options: { value: string; name: string }[];
  }[];
};

function programChoice(category: "model" | "thought_level") {
  const choice = PROGRAM_ANSWER.configOptions.find((option) => option.category === category);
  if (!choice) throw new Error(`The program's answer offers no ${category} choice`);
  return choice;
}

function accountVault() {
  const paths = appPathsFor(scratchDir("infinitary-vault-"));
  mkdirSync(paths.accountsDir, { recursive: true });
  // The entry a sign-in writes, which is also how an account saved before Antigravity was removed reads.
  writeFileSync(
    join(paths.accountsDir, "registry.json"),
    JSON.stringify({
      version: 1,
      accounts: [
        {
          id: SAVED_ID,
          providerId: ANTIGRAVITY_PROVIDER_ID,
          kind: "subscription_oauth",
          label: "Personal",
          enabled: true,
          createdAt: 3,
        },
      ],
      pins: {},
    }),
  );
  const backend: AccountBackend = {
    id: "antigravity",
    authTypes: () => ["oauth"],
    login: async () => {},
    logout: async () => ({ login: "kept" }),
    health: async () => ({ state: "healthy", authType: "oauth" }),
    renew: async () => ({ outcome: "unsupported" }),
    status: async () => statusFromHealth({ state: "healthy", authType: "oauth" }),
    binding: () => ({ via: "antigravity-login" }),
  };
  return AccountVault.create(paths, {
    backends: [backend],
    // The shipped list, which serves until an account's own read succeeds
    // (`createAccountStore`).
    modelsForAccount: ({ providerId }) =>
      providerId === ANTIGRAVITY_PROVIDER_ID ? antigravityAvailableModels() : [],
  });
}

/**
 * The app's routing over the vault's accounts: the router and account
 * selector, walking the quota service's catalog of the shipped Antigravity
 * rows with allowance to spare.
 */
function routing(vault: AccountVault) {
  const db = openInMemoryDatabase();
  const quota = {
    latest: () => undefined,
    latestModels: () => ({
      generatedAt: "now",
      models: antigravityAvailableModels().map((model) => ({
        provider: "antigravity",
        id: model.id,
        label: model.name,
        effectivePercentRemaining: 90,
      })),
    }),
    refresh: async () => undefined,
  } as unknown as QuotaService;
  const availableModels = () => vault.availableModelsByAccount().flatMap((row) => row.models);
  const router = new Router({
    decisions: new DecisionStore(db),
    settings: new SettingsStore(db),
    quota,
    availableModels,
  });
  const selector = new AccountSelector({
    pool: vault,
    quota,
    flagshipAccountId: () => null,
    decisions: new DecisionStore(db),
    accountModels: () => vault.availableModelsByAccount(),
  });
  return { quota, router, selector, placed: { work: [], samples: [], charges: {} } };
}

function program(scenario: AgyScenario) {
  const dir = scratchDir("infinitary-antigravity-home-");
  const scenarioPath = join(dir, "scenario.json");
  const logPath = join(dir, "agy-log.jsonl");
  writeFileSync(scenarioPath, JSON.stringify(scenario));
  const person = join(dir, "person");
  mkdirSync(person);
  const cwd = join(dir, "project");
  mkdirSync(cwd);
  const log = () =>
    readFileSync(logPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  return {
    launch: () => ({ command: process.execPath, args: [STAND_IN, scenarioPath, logPath] }),
    person,
    cwd,
    recordDir: join(dir, "record"),
    log,
  };
}

describe("a restored Antigravity account on this computer", () => {
  it("takes routed crewmate work, and a sign-in refused on reopening withholds it from routing and allowance reads", async () => {
    const vault = accountVault();
    await vault.status(SAVED_ID);
    const { quota, router, selector, placed } = routing(vault);

    const choice = router.preview("tidy the notes", UNCLEAR, { placed })?.result.choice;
    expect(choice?.provider).toBe(ANTIGRAVITY_PROVIDER_ID);
    expect(choice?.id).toMatch(/^gemini-/);
    const accountId = selector.crewAccount(ANTIGRAVITY_PROVIDER_ID, choice?.id ?? "", placed);
    expect(accountId).toBe(SAVED_ID);
    const binding = await new SessionBinder({
      runtimeFor: () => Promise.reject(new Error("no Pi runtime here")),
    }).bindAccount(SAVED_ID, ANTIGRAVITY_PROVIDER_ID);
    expect(binding).toEqual({ backend: "antigravity", accountId: SAVED_ID });

    // The conversation the task ran is reopened, and the program's sign-in is gone.
    const agy = program({ resume: true, authAt: "session/resume", turns: [] });
    const reads: string[] = [];
    const home = new AntigravityHome({
      launch: agy.launch,
      home: agy.person,
      readUsage: async (): Promise<UsageRead> => {
        reads.push("read");
        return { status: "unreadable", detail: "not read here" };
      },
    });
    home.connect(
      vault,
      { record: () => {} },
      quota,
      (id, cutOff) =>
        recordCutOff(
          {
            providerOf: (accountId) => vault.get(accountId)?.providerId,
            latest: () => undefined,
            sensedLeft: () => undefined,
            hold: (accountId, held, seen) => vault.noteCutOff(accountId, held, seen),
            holding: (accountId) => vault.cutOff(accountId)?.class === "no_headroom",
            refuse: () => {},
            refresh: () => {},
          },
          id,
          cutOff,
          Date.now(),
        ),
      { served: { refresh: async () => undefined }, accountsDir: scratchDir("infinitary-vault-") },
    );
    const spec = codingSpec({
      binding,
      cwd: agy.cwd,
      instructions: "You are a crewmate on the print shop project.",
      tools: [],
      recordDir: agy.recordDir,
    });
    const factory = home.sessions("9.9.9-test", { refresh: async () => undefined });
    const resumed = {
      ...spec,
      shape:
        spec.shape.turns === "rolling"
          ? {
              ...spec.shape,
              record: {
                ...spec.shape.record,
                resume: { backend: "antigravity" as const, sessionId: "standin-earlier" },
              },
            }
          : spec.shape,
    };
    await expect(factory.open(resumed)).rejects.toThrow(ANTIGRAVITY_WORDS.signedOut);
    expect(agy.log()).toContainEqual(expect.objectContaining({ method: "session/resume" }));

    expect(vault.cutOff(SAVED_ID)?.class).toBe("signed_out");
    expect(router.preview("tidy the notes", UNCLEAR, { placed })?.result.choice).toBeUndefined();
    expect(selector.crewAccount(ANTIGRAVITY_PROVIDER_ID, choice?.id ?? "", placed)).toBeUndefined();
    expect(await home.press()).toBe(false);
    expect(reads).toEqual([]);
  });
});

describe("a new Antigravity account on this computer", () => {
  it("is routed, before any session, only a model the program offers, and its first turn runs on it", async () => {
    // INF-8117: the shipped list named gemini-3.8-flash after the program
    // stopped offering it, so a new account's first turn was refused with
    // "Antigravity does not offer the model gemini-3.8-flash on this sign-in".
    const offered = programChoice("model");
    const offeredIds = offered.options.map((option) => option.value);
    for (const model of antigravityAvailableModels()) expect(offeredIds).toContain(model.id);

    const vault = accountVault();
    await vault.status(SAVED_ID);
    const { router, selector, placed } = routing(vault);
    const choice = router.preview("tidy the notes", UNCLEAR, { placed })?.result.choice;
    expect(choice?.provider).toBe(ANTIGRAVITY_PROVIDER_ID);
    expect(offeredIds).toContain(choice?.id);
    expect(selector.crewAccount(ANTIGRAVITY_PROVIDER_ID, choice?.id ?? "", placed)).toBe(SAVED_ID);
    const binding = await new SessionBinder({
      runtimeFor: () => Promise.reject(new Error("no Pi runtime here")),
    }).bindAccount(SAVED_ID, ANTIGRAVITY_PROVIDER_ID);

    const agy = program({
      models: offered.options.map((option) => ({ id: option.value, name: option.name })),
      currentModel: offered.currentValue,
      thoughtLevels: programChoice("thought_level").options.map((option) => option.value),
      turns: [[{ say: "Tidied the notes." }]],
    });
    const home = new AntigravityHome({ launch: agy.launch, home: agy.person });
    const factory = home.sessions("9.9.9-test", { refresh: async () => undefined });
    const session = await factory.open(
      codingSpec({
        binding,
        cwd: agy.cwd,
        model: { provider: ANTIGRAVITY_PROVIDER_ID, id: choice?.id ?? "" },
        recordDir: agy.recordDir,
      }),
    );
    const events: SessionEvent[] = [];
    session.subscribe((event) => events.push(event));
    try {
      await session.prompt("Tidy the notes.");
    } finally {
      session.dispose();
      await session.closed();
    }

    expect(events).toContainEqual({
      type: "model_served",
      model: { provider: ANTIGRAVITY_PROVIDER_ID, id: choice?.id },
    });
    expect(events.map((event) => event.type)).not.toContain("turn_failed");
    expect(events.at(-1)).toEqual({ type: "turn_closed", text: "Tidied the notes." });
  });
});

/**
 * Intent: INA-21 direct multi-account agy routing & upstream 4b543d48ae port:
 * - 5h/weekly limits reported via errorStep or -32603 hold consumer accounts via spentUntil.
 * - Antigravity Enterprise accounts with keepGoingOnCredits=true skip spentUntil holds on PAYG overage.
 * - Explicit profileHome takes precedence over stale antigravity-folder.json.
 * - authMode="adc" skips OAuth token checks and treats empty quota buckets as unmeasured.
 */
describe("Antigravity limit holds, PAYG overage, profileHome precedence, and ADC", () => {
  const HOUR = 3_600_000;
  const ahead = (ms: number) => Math.floor(Date.now() / 1000) * 1000 + ms;
  const printed = (at: number) => new Date(at).toISOString().replace(".000Z", "Z");

  function usageReport(
    left: { weekly: number; fiveHour?: number },
    resets: { weekly: number; fiveHour?: number },
  ) {
    const report = JSON.parse(readFileSync("tests/fixtures/antigravity/usage-report.json", "utf8"));
    const [gemini] = report.command.data.groups;
    gemini.buckets[0].remaining_fraction = left.weekly;
    gemini.buckets[0].reset_time = printed(resets.weekly);
    if (left.fiveHour !== undefined) {
      gemini.buckets.push({
        id: "gemini-five-hour",
        name: "Five Hour Limit Remaining",
        window: "five-hour-as-yet-unseen",
        remaining_fraction: left.fiveHour,
        reset_time: printed(resets.fiveHour ?? 0),
      });
    }
    return JSON.stringify(report);
  }

  function readOf(stdout: string): UsageRead {
    const windows = parseUsageReport(stdout, Date.now());
    const limits = parseGeminiLimits(stdout);
    if (!windows) return { status: "unreadable", detail: "no plan windows" };
    return { status: "ok", windows, ...(limits ? { limits } : {}) };
  }

  it("holds a consumer account via spentUntil on errorStep and -32603, and skips the hold when keepGoingOnCredits is on", async () => {
    const fiveHourReset = ahead(4 * HOUR);
    const weeklyReset = ahead(72 * HOUR);
    const spentReport = readOf(
      usageReport({ weekly: 0.4, fiveHour: 0 }, { weekly: weeklyReset, fiveHour: fiveHourReset }),
    );
    const agyErrorStep = program({
      models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon" }],
      currentModel: "gemini-4-neon",
      turns: [[{ errorStep: "Five hour limit reached." }]],
    });
    const agyPromptError = program({
      models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon" }],
      currentModel: "gemini-4-neon",
      turns: [[{ promptError: "Internal error: quota exhausted" }]],
    });
    const agyWorkOverage = program({
      models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon" }],
      currentModel: "gemini-4-neon",
      turns: [[{ errorStep: "Included quota reached, continuing on PAYG." }]],
    });
    const agyFalsePositive = program({
      models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon" }],
      currentModel: "gemini-4-neon",
      turns: [[{ say: "I hit my five hour limit." }]],
    });
    let currentLaunch = agyErrorStep.launch;
    let usageReadResult: UsageRead = spentReport;
    const home = new AntigravityHome({
      launch: () => currentLaunch(),
      home: agyErrorStep.person,
      readUsage: async () => usageReadResult,
    });
    const root = scratchDir("infinitary-agy-limit-");
    const accountsDir = join(root, "accounts");
    mkdirSync(accountsDir, { recursive: true });
    writeFileSync(
      join(accountsDir, "registry.json"),
      JSON.stringify({
        version: 1,
        accounts: [
          {
            id: "acct_personal",
            providerId: ANTIGRAVITY_PROVIDER_ID,
            kind: "subscription_oauth",
            label: "Personal",
            enabled: true,
            createdAt: 1,
          },
          {
            id: "acct_work",
            providerId: ANTIGRAVITY_PROVIDER_ID,
            kind: "subscription_oauth",
            label: "Work",
            enabled: true,
            createdAt: 2,
            antigravityEnterprise: { project: "gemini-enterprise-subscription" },
          },
        ],
        pins: { [ANTIGRAVITY_PROVIDER_ID]: "acct_personal" },
      }),
    );
    const vault = AccountVault.create({ accountsDir }, { backends: [home.backend] });
    const personalId = "acct_personal";
    const workId = "acct_work";
    vault.setKeepGoingOnCredits(workId, true);

    home.connect(
      vault,
      { record: () => {} },
      { latest: () => undefined, refresh: async () => undefined },
      (accountId, cutOff) => {
        vault.noteCutOff(accountId, cutOff);
      },
      { served: { refresh: async () => undefined }, accountsDir },
    );

    const factory = home.sessions("9.9.9-test", { refresh: async () => undefined });
    const binder = new SessionBinder({
      runtimeFor: () => Promise.reject(new Error("no Pi runtime")),
    });

    // 1. Personal hits errorStep -> spentUntil reads 5h 0% -> no_headroom with fiveHourReset
    const personalEvents: SessionEvent[] = [];
    const s1 = await factory.open(
      codingSpec({
        binding: await binder.bindAccount(personalId, ANTIGRAVITY_PROVIDER_ID),
        cwd: agyErrorStep.cwd,
        model: { provider: ANTIGRAVITY_PROVIDER_ID, id: "gemini-4-neon" },
        recordDir: join(root, "rec-1"),
      }),
    );
    s1.subscribe((e) => personalEvents.push(e));
    try {
      await s1.prompt("Do work.");
    } finally {
      s1.dispose();
      await s1.closed();
    }
    expect(personalEvents).toContainEqual(
      expect.objectContaining({
        type: "turn_failed",
        cutOff: { class: "no_headroom", resetsAt: fiveHourReset },
      }),
    );

    // 2. Personal hits -32603 -> also records no_headroom with fiveHourReset
    currentLaunch = agyPromptError.launch;
    const personalErrEvents: SessionEvent[] = [];
    const s2 = await factory.open(
      codingSpec({
        binding: await binder.bindAccount(personalId, ANTIGRAVITY_PROVIDER_ID),
        cwd: agyPromptError.cwd,
        model: { provider: ANTIGRAVITY_PROVIDER_ID, id: "gemini-4-neon" },
        recordDir: join(root, "rec-2"),
      }),
    );
    s2.subscribe((e) => personalErrEvents.push(e));
    try {
      await s2.prompt("Do more work.");
    } finally {
      s2.dispose();
      await s2.closed();
    }
    expect(personalErrEvents).toContainEqual(
      expect.objectContaining({
        type: "turn_failed",
        cutOff: { class: "no_headroom", resetsAt: fiveHourReset },
      }),
    );

    // 3. Work has keepGoingOnCredits=true -> spentUntil returns undefined, so no no_headroom hold!
    currentLaunch = agyWorkOverage.launch;
    const workEvents: SessionEvent[] = [];
    const s3 = await factory.open(
      codingSpec({
        binding: await binder.bindAccount(workId, ANTIGRAVITY_PROVIDER_ID),
        cwd: agyWorkOverage.cwd,
        model: { provider: ANTIGRAVITY_PROVIDER_ID, id: "gemini-4-neon" },
        recordDir: join(root, "rec-3"),
      }),
    );
    s3.subscribe((e) => workEvents.push(e));
    try {
      await s3.prompt("Run on PAYG overage.");
    } finally {
      s3.dispose();
      await s3.closed();
    }
    expect(workEvents.map((e) => e.type)).not.toContain("turn_failed");
    expect(vault.cutOff(workId)).toBeUndefined();

    // 4. errorStep when usage report still shows room > 0 never produces a no_headroom hold.
    usageReadResult = readOf(
      usageReport({ weekly: 0.7, fiveHour: 0.5 }, { weekly: weeklyReset, fiveHour: fiveHourReset }),
    );
    currentLaunch = agyErrorStep.launch;
    const roomEvents: SessionEvent[] = [];
    const sRoom = await factory.open(
      codingSpec({
        binding: await binder.bindAccount(personalId, ANTIGRAVITY_PROVIDER_ID),
        cwd: agyErrorStep.cwd,
        model: { provider: ANTIGRAVITY_PROVIDER_ID, id: "gemini-4-neon" },
        recordDir: join(root, "rec-room"),
      }),
    );
    sRoom.subscribe((e) => roomEvents.push(e));
    try {
      await sRoom.prompt("Error step while room remains.");
    } finally {
      sRoom.dispose();
      await sRoom.closed();
    }
    expect(roomEvents.map((e) => e.type)).not.toContain("turn_failed");

    // 5. Ordinary words looking like a limit never hold the account.
    currentLaunch = agyFalsePositive.launch;
    const fpEvents: SessionEvent[] = [];
    const s4 = await factory.open(
      codingSpec({
        binding: await binder.bindAccount(personalId, ANTIGRAVITY_PROVIDER_ID),
        cwd: agyFalsePositive.cwd,
        model: { provider: ANTIGRAVITY_PROVIDER_ID, id: "gemini-4-neon" },
        recordDir: join(root, "rec-4"),
      }),
    );
    s4.subscribe((e) => fpEvents.push(e));
    try {
      await s4.prompt("Say something.");
    } finally {
      s4.dispose();
      await s4.closed();
    }
    expect(fpEvents.map((e) => e.type)).not.toContain("turn_failed");

    // 5. Hold recovery: a reading with room on weekly alone keeps a 5h hold; room on every bucket clears it.
    vault.noteCutOff(personalId, { class: "no_headroom", resetsAt: fiveHourReset });
    expect(vault.cutOff(personalId)?.class).toBe("no_headroom");
    usageReadResult = readOf(
      usageReport({ weekly: 0.9, fiveHour: 0 }, { weekly: weeklyReset, fiveHour: fiveHourReset }),
    );
    await home.press();
    expect(vault.cutOff(personalId)?.class).toBe("no_headroom");
    usageReadResult = readOf(
      usageReport({ weekly: 0.9, fiveHour: 0.8 }, { weekly: weeklyReset, fiveHour: fiveHourReset }),
    );
    await home.press();
    expect(vault.cutOff(personalId)).toBeUndefined();
  });

  it("checks all enabled Antigravity accounts in spread mode, skips Enterprise and ADC in press/runout polling, purges stale Enterprise rows on connect, and deduplicates per-account onTurn reads", async () => {
    const root = scratchDir("infinitary-agy-spread-poll-");
    const accountsDir = join(root, "accounts");
    mkdirSync(accountsDir, { recursive: true });
    writeFileSync(
      join(accountsDir, "registry.json"),
      JSON.stringify({
        version: 1,
        accounts: [
          {
            id: "acct_personal",
            providerId: ANTIGRAVITY_PROVIDER_ID,
            kind: "subscription_oauth",
            label: "Personal",
            enabled: true,
            createdAt: 1,
          },
          {
            id: "acct_work",
            providerId: ANTIGRAVITY_PROVIDER_ID,
            kind: "subscription_oauth",
            label: "Work",
            enabled: true,
            createdAt: 2,
            antigravityEnterprise: { project: "gemini-enterprise-subscription" },
          },
          {
            id: "acct_adc",
            providerId: ANTIGRAVITY_PROVIDER_ID,
            kind: "subscription_oauth",
            label: "First Mate ADC",
            enabled: true,
            createdAt: 3,
            antigravityEnterprise: {
              authMode: "adc",
              project: "raneen-agentic-development",
              credentialsPath: join(root, "adc.json"),
            },
          },
        ],
        pins: { [ANTIGRAVITY_PROVIDER_ID]: "acct_personal" },
      }),
    );
    const readIds: string[] = [];
    const forgottenIds: string[] = [];
    const agy = program({
      models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon" }],
      currentModel: "gemini-4-neon",
      turns: [],
    });
    const home = new AntigravityHome({
      program: agy.launch,
      home: agy.person,
      readUsage: async (account) => {
        if (account) readIds.push(account.id);
        return {
          status: "ok",
          windows: [{ windowId: "seven_day", status: "allowed", utilization: 0.1, at: Date.now() }],
        };
      },
    });
    const vault = AccountVault.create({ accountsDir }, { backends: [home.backend] });
    home.connect(
      vault,
      { record: () => {}, forget: (accountId) => forgottenIds.push(accountId) },
      { latest: () => undefined, refresh: async () => undefined },
      (accountId, cutOff) => vault.noteCutOff(accountId, cutOff),
      { served: { refresh: async () => undefined }, accountsDir },
    );

    // connect purges stale pushed_quota rows for unmetered Enterprise and ADC accounts only.
    expect(forgottenIds).toEqual(["acct_work", "acct_adc"]);

    // onPress skips Enterprise and ADC accounts and reads only Personal.
    await home.press();
    expect(readIds).toEqual(["acct_personal"]);

    // Spread-mode checkOffers checks every enabled Antigravity account (not only the pinned one).
    await home.checkOffers();
    expect(home.offers.heardAt("acct_personal")).toBeDefined();
    expect(home.offers.heardAt("acct_work")).toBeDefined();
    expect(home.offers.heardAt("acct_adc")).toBeDefined();

    // Direct AntigravityAllowance checks: onActiveRunOut skips Enterprise/ADC, and onTurn deduplicates concurrent reads per consumer account.
    const allowanceReads: string[] = [];
    let releaseFirstRead: (() => void) | undefined;
    const firstReadGate = new Promise<void>((resolve) => {
      releaseFirstRead = resolve;
    });
    const allowance = new AntigravityAllowance({
      accounts: () => [
        { id: "acct_personal", enabled: true, signedOut: false },
        { id: "acct_personal_2", enabled: true, signedOut: false },
        {
          id: "acct_work",
          enabled: true,
          signedOut: false,
          enterprise: { project: "gemini-enterprise-subscription" },
        },
        {
          id: "acct_adc",
          enabled: true,
          signedOut: false,
          enterprise: { authMode: "adc", project: "raneen-agentic-development" },
        },
      ],
      activeAccountId: () => "acct_personal",
      record: () => {},
      read: async (account) => {
        if (account) allowanceReads.push(account.id);
        if (account?.id === "acct_personal_2" && allowanceReads.length === 1) {
          await firstReadGate;
        }
        return {
          status: "ok",
          windows: [{ windowId: "seven_day", status: "allowed", utilization: 0.1, at: Date.now() }],
        };
      },
      every: () => () => {},
    });

    // Two concurrent onTurn(true, "acct_personal_2") calls deduplicate into a single in-flight read; Enterprise and ADC are skipped.
    allowance.onTurn(true, "acct_personal_2");
    allowance.onTurn(true, "acct_personal_2");
    allowance.onTurn(true, "acct_work");
    allowance.onTurn(true, "acct_adc");
    releaseFirstRead?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(allowanceReads).toEqual(["acct_personal_2"]);
    allowance.onTurn(false, "acct_personal_2");
    allowance.onTurn(false, "acct_personal_2");
    allowance.onTurn(false, "acct_work");
    allowance.onTurn(false, "acct_adc");

    // onActiveRunOut reads the other consumer account and skips Enterprise and ADC.
    allowanceReads.length = 0;
    await allowance.onActiveRunOut("acct_personal");
    expect(allowanceReads).toEqual(["acct_personal_2"]);
  });

  it("gives explicit profileHome precedence over stale antigravity-folder.json and skips OAuth token checks for authMode adc", async () => {
    const root = scratchDir("infinitary-agy-precedence-");
    const accountsDir = join(root, "accounts");
    const profileHome = join(root, "profiles", "raneen");
    mkdirSync(accountsDir, { recursive: true });
    mkdirSync(profileHome, { recursive: true });
    writeFileSync(
      join(accountsDir, "registry.json"),
      JSON.stringify({
        version: 1,
        accounts: [
          {
            id: "acct_work",
            providerId: ANTIGRAVITY_PROVIDER_ID,
            kind: "subscription_oauth",
            label: "Work",
            enabled: true,
            createdAt: 1,
            antigravityEnterprise: {
              project: "gemini-enterprise-subscription",
              profileHome,
            },
          },
          {
            id: "acct_adc",
            providerId: ANTIGRAVITY_PROVIDER_ID,
            kind: "subscription_oauth",
            label: "First Mate ADC",
            enabled: true,
            createdAt: 2,
            antigravityEnterprise: {
              authMode: "adc",
              project: "raneen-agentic-development",
              credentialsPath: join(root, "adc.json"),
            },
          },
        ],
        pins: {},
      }),
    );

    const agy = program({ turns: [] });
    const home = new AntigravityHome({
      program: agy.launch,
      home: agy.person,
      readUsage: async () => ({ status: "unreadable", detail: "no plan windows" }),
    });
    const vault = AccountVault.create({ accountsDir }, { backends: [home.backend] });
    home.bindVault(vault, accountsDir);

    const workId = "acct_work";
    // Write a stale antigravity-folder.json with NO token file inside it.
    const workDir = join(accountsDir, ANTIGRAVITY_PROVIDER_ID, workId);
    writeAntigravityFolder(workDir);

    const adcId = "acct_adc";

    // Neither Work (explicit profileHome) nor First Mate (authMode adc) should bind to antigravity-folder
    // or fail health due to missing OAuth folder tokens.
    expect(vault.binding(workId)).toEqual({ via: "antigravity-login" });
    expect(vault.binding(adcId)).toEqual({ via: "antigravity-login" });
    expect((await vault.health(workId, { refresh: true })).state).toBe("healthy");
    expect((await vault.health(adcId, { refresh: true })).state).toBe("healthy");
  });
});
