import type { QuotaSnapshotView } from "@shared/quota";
import { describe, expect, it, vi } from "vitest";
import { openInMemoryDatabase } from "../storage/db";
import { DecisionStore } from "../storage/decisionStore";
import { type AccountPool, AccountSelector } from "./accountRouter";
import type { PlacedWorkData } from "./placedWork";

const snapshot = (
  rows: { accountId: string; percent: number | undefined }[],
): QuotaSnapshotView => ({
  generatedAt: "2026-08-17T12:00:00Z",
  fetchedAt: Date.parse("2026-08-17T12:00:00Z"),
  providers: rows.map((row) => ({
    provider: "codex",
    label: "Codex",
    accountId: row.accountId,
    accountLabel: row.accountId,
    status: "ok" as const,
    stale: false,
    windows:
      row.percent === undefined
        ? []
        : [{ id: "weekly", label: "weekly", percentRemaining: row.percent }],
  })),
});

function pool(
  accounts: {
    id: string;
    enabled?: boolean;
    connected?: boolean;
    withheld?: string;
    lastSelectedAt?: number;
  }[],
  pinned?: string,
): AccountPool & { marked: string[] } {
  const marked: string[] = [];
  return {
    marked,
    list: (providerId?: string) =>
      accounts
        .filter(() => providerId === undefined || providerId === "openai-codex")
        .map((account) => ({
          id: account.id,
          providerId: "openai-codex",
          label: account.id,
          enabled: account.enabled ?? true,
          ...(account.lastSelectedAt !== undefined
            ? { lastSelectedAt: account.lastSelectedAt }
            : {}),
        })),
    pinnedAccount: () => pinned,
    connectedSync: (accountId) => accounts.find((account) => account.id === accountId)?.connected,
    withheldReason: (accountId) => accounts.find((account) => account.id === accountId)?.withheld,
    markSelected: (accountId) => {
      marked.push(accountId);
    },
  };
}

describe("AccountSelector", () => {
  // INF-5438 round 6 finding 9: a wait for a model compares what a pick reads
  // of each account - here one account's window for one model, spent and
  // then recovered - so the wait ends when that account can serve again.
  it("reads one account's window for one model recovering as a change, as the pick does", async () => {
    const reading = (percent: number): QuotaSnapshotView => {
      const view = snapshot([{ accountId: "acct_a", percent: 80 }]);
      const row = view.providers[0];
      if (!row) throw new Error("no row");
      row.windows = [
        ...row.windows,
        { id: "model:gpt-6.1-terra:7d", label: "Terra weekly", percentRemaining: percent },
      ];
      return view;
    };
    let latest = reading(0);
    const selector = new AccountSelector({
      pool: pool([{ id: "acct_a" }]),
      quota: { latest: () => latest },
      flagshipAccountId: () => null,
      decisions: new DecisionStore(openInMemoryDatabase()),
    });
    const spent = selector.servingState();
    latest = reading(0);
    expect(selector.servingState()).toBe(spent);
    latest = reading(40);
    expect(selector.servingState()).not.toBe(spent);
  });

  // INF-5438 round 8 finding 9: an account whose allowance is spent does not
  // serve a model now, as a pick reads it, and serves it again once it recovers.
  it("reads an account with spent allowance as serving nothing now", () => {
    let percent = 0;
    const selector = new AccountSelector({
      pool: pool([{ id: "acct_a" }]),
      quota: { latest: () => snapshot([{ accountId: "acct_a", percent }]) },
      flagshipAccountId: () => null,
      decisions: new DecisionStore(openInMemoryDatabase()),
    });
    const terra = { provider: "openai-codex", id: "gpt-6.1-terra" };
    expect(selector.servesNow("acct_a", terra, null)).toBe(false);
    percent = 40;
    expect(selector.servesNow("acct_a", terra, null)).toBe(true);
  });

  // #982: each model group in an Antigravity usage report has its own limit,
  // so a model is ranked by its own group's room (`groupWindowId` names the
  // windows `model:gemini:7d` and `model:claude+gpt:7d`).
  it("ranks a model by the room left in its own group's limit", async () => {
    // Each group's weekly limit, three days into its week, as the report reads.
    const week = { resetsAtMs: Date.now() + 4 * 86_400_000, windowSeconds: 7 * 86_400 };
    const groups = (gemini: number, claude: number): QuotaSnapshotView["providers"][number] => ({
      provider: "codex",
      label: "Codex",
      accountId: "",
      accountLabel: "",
      status: "ok",
      stale: false,
      windows: [
        { id: "model:gemini:7d", label: "weekly (Gemini)", percentRemaining: gemini, ...week },
        {
          id: "model:claude+gpt:7d",
          label: "weekly (Claude, GPT)",
          percentRemaining: claude,
          ...week,
        },
      ],
    });
    const view: QuotaSnapshotView = {
      ...snapshot([]),
      providers: [
        { ...groups(90, 30), accountId: "acct_a", accountLabel: "acct_a" },
        { ...groups(20, 60), accountId: "acct_b", accountLabel: "acct_b" },
      ],
    };
    const selector = new AccountSelector({
      pool: pool([{ id: "acct_a" }, { id: "acct_b" }]),
      quota: { latest: () => view },
      flagshipAccountId: () => null,
      decisions: new DecisionStore(openInMemoryDatabase()),
    });
    expect(
      await selector.selectForSpawn("task-1", "openai-codex", { model: "claude-opus-5-5" }),
    ).toBe("acct_b");
    expect(await selector.selectForSpawn("task-2", "openai-codex", { model: "gpt-oss-120b" })).toBe(
      "acct_b",
    );
    expect(
      await selector.selectForSpawn("task-3", "openai-codex", { model: "gemini-4-hydrogen" }),
    ).toBe("acct_a");
  });

  // INA-30: a five-hour session limit (`model:<families>:5h`) bounds its own
  // model group beside the weekly window, so a low 5h window moves Gemini
  // work to an account with headroom without affecting Claude or GPT models.
  it("ranks a model by the tighter of its group's five-hour and weekly limits", async () => {
    const now = Date.now();
    const session = { resetsAtMs: now + 3 * 3_600_000, windowSeconds: 5 * 3_600 };
    const week = { resetsAtMs: now + 4 * 86_400_000, windowSeconds: 7 * 86_400 };
    const view: QuotaSnapshotView = {
      ...snapshot([]),
      providers: [
        {
          provider: "codex",
          label: "Codex",
          accountId: "acct_a",
          accountLabel: "acct_a",
          status: "ok",
          stale: false,
          windows: [
            { id: "model:gemini:5h", label: "session (Gemini)", percentRemaining: 4, ...session },
            { id: "model:gemini:7d", label: "weekly (Gemini)", percentRemaining: 90, ...week },
            {
              id: "model:claude+gpt:5h",
              label: "session (Claude, GPT)",
              percentRemaining: 95,
              ...session,
            },
            {
              id: "model:claude+gpt:7d",
              label: "weekly (Claude, GPT)",
              percentRemaining: 95,
              ...week,
            },
          ],
        },
        {
          provider: "codex",
          label: "Codex",
          accountId: "acct_b",
          accountLabel: "acct_b",
          status: "ok",
          stale: false,
          windows: [
            { id: "model:gemini:5h", label: "session (Gemini)", percentRemaining: 85, ...session },
            { id: "model:gemini:7d", label: "weekly (Gemini)", percentRemaining: 75, ...week },
            {
              id: "model:claude+gpt:5h",
              label: "session (Claude, GPT)",
              percentRemaining: 40,
              ...session,
            },
            {
              id: "model:claude+gpt:7d",
              label: "weekly (Claude, GPT)",
              percentRemaining: 40,
              ...week,
            },
          ],
        },
      ],
    };
    const selector = new AccountSelector({
      pool: pool([{ id: "acct_a" }, { id: "acct_b" }]),
      quota: { latest: () => view },
      flagshipAccountId: () => null,
      decisions: new DecisionStore(openInMemoryDatabase()),
    });
    expect(
      await selector.selectForSpawn("task-1", "openai-codex", { model: "gemini-4-hydrogen" }),
    ).toBe("acct_b");
    expect(
      await selector.selectForSpawn("task-2", "openai-codex", { model: "claude-opus-5-5" }),
    ).toBe("acct_a");
  });

  it("selects the best-headroom account at spawn and records the decision", async () => {
    const db = openInMemoryDatabase();
    const accounts = pool([{ id: "acct_a" }, { id: "acct_b" }]);
    const selector = new AccountSelector({
      pool: accounts,
      quota: {
        latest: () =>
          snapshot([
            { accountId: "acct_a", percent: 20 },
            { accountId: "acct_b", percent: 70 },
          ]),
      },
      flagshipAccountId: () => null,
      decisions: new DecisionStore(db),
    });
    const chosen = await selector.selectForSpawn("task-1", "openai-codex");
    expect(chosen).toBe("acct_b");
    expect(accounts.marked).toEqual(["acct_b"]);
    const row = db
      .prepare("SELECT provider, account_id, reasons_json FROM account_decisions WHERE task_id = ?")
      .get("task-1") as { provider: string; account_id: string; reasons_json: string };
    expect(row.provider).toBe("openai-codex");
    expect(row.account_id).toBe("acct_b");
    expect(JSON.parse(row.reasons_json).join(" ")).toContain("most headroom");
  });

  it("binds only an account of the provider whose sign-in lists the routed model", async () => {
    const db = openInMemoryDatabase();
    const accounts = pool([{ id: "acct_a" }, { id: "acct_b" }]);
    const selector = new AccountSelector({
      pool: accounts,
      // The roomier account's plan does not list Terra; the other's does.
      quota: {
        latest: () =>
          snapshot([
            { accountId: "acct_a", percent: 20 },
            { accountId: "acct_b", percent: 70 },
          ]),
      },
      accountModels: () => [
        { accountId: "acct_a", models: [{ provider: "openai-codex", id: "gpt-6.1-terra" }] },
        { accountId: "acct_b", models: [{ provider: "openai-codex", id: "gpt-6.1-sol" }] },
      ],
      flagshipAccountId: () => null,
      decisions: new DecisionStore(db),
    });
    const pick = await selector.pickForSpawn("task-1", "openai-codex", { model: "gpt-6.1-terra" });
    expect(pick.accountId).toBe("acct_a");
    // Nothing is written until the move that uses it commits.
    expect(accounts.marked).toEqual([]);
    pick.record();
    pick.selected();
    expect(accounts.marked).toEqual(["acct_a"]);
    expect(await selector.selectForSpawn("task-2", "openai-codex", { model: "gpt-6.1-sol" })).toBe(
      "acct_b",
    );
  });

  it("prefers an account whose list confirms the routed model over one with no list", async () => {
    const db = openInMemoryDatabase();
    const accounts = pool([{ id: "acct_a" }, { id: "acct_b" }]);
    const selector = new AccountSelector({
      pool: accounts,
      // The roomier account has read no list yet; the other's lists Terra.
      quota: {
        latest: () =>
          snapshot([
            { accountId: "acct_a", percent: 70 },
            { accountId: "acct_b", percent: 20 },
          ]),
      },
      accountModels: () => [
        { accountId: "acct_b", models: [{ provider: "openai-codex", id: "gpt-6.1-terra" }] },
      ],
      flagshipAccountId: () => null,
      decisions: new DecisionStore(db),
    });
    expect(
      await selector.selectForSpawn("task-1", "openai-codex", { model: "gpt-6.1-terra" }),
    ).toBe("acct_b");
    // With no account confirming the model, the one with no list still serves.
    expect(await selector.selectForSpawn("task-2", "openai-codex", { model: "gpt-6.1-luna" })).toBe(
      "acct_a",
    );
  });

  // INF-443 piece 2: the record shows each account's reading and fate.
  it("saves every account's reading and what became of it", async () => {
    const db = openInMemoryDatabase();
    const selector = new AccountSelector({
      pool: pool([{ id: "acct_a" }, { id: "acct_b" }, { id: "acct_c", enabled: false }]),
      quota: {
        latest: () =>
          snapshot([
            { accountId: "acct_a", percent: 20 },
            { accountId: "acct_b", percent: 70 },
          ]),
      },
      flagshipAccountId: () => null,
      decisions: new DecisionStore(db),
    });
    await selector.selectForSpawn("task-1", "openai-codex");
    const row = db
      .prepare("SELECT facts_json FROM decisions WHERE kind = 'account' AND task_id = ?")
      .get("task-1") as { facts_json: string };
    expect(JSON.parse(row.facts_json)).toEqual({
      kind: "account-candidates",
      candidates: [
        { accountId: "acct_a", label: "acct_a", percentRemaining: 20, status: "eligible" },
        { accountId: "acct_b", label: "acct_b", percentRemaining: 70, status: "picked" },
        { accountId: "acct_c", label: "acct_c", status: "skipped: disabled" },
      ],
    });
  });

  it("returns undefined when the provider has no accounts (base runtime serves)", async () => {
    const selector = new AccountSelector({
      pool: pool([]),
      quota: { latest: () => undefined },
      flagshipAccountId: () => null,
      decisions: new DecisionStore(openInMemoryDatabase()),
    });
    expect(await selector.selectForSpawn("task-1", "openai-codex")).toBeUndefined();
  });

  it("protects the flagship account from crewmate selection", async () => {
    const selector = new AccountSelector({
      pool: pool([{ id: "acct_flag" }, { id: "acct_b" }]),
      quota: {
        latest: () =>
          snapshot([
            { accountId: "acct_flag", percent: 90 },
            { accountId: "acct_b", percent: 25 },
          ]),
      },
      flagshipAccountId: () => "acct_flag",
      decisions: new DecisionStore(openInMemoryDatabase()),
    });
    expect(await selector.selectForSpawn("task-1", "openai-codex")).toBe("acct_b");
  });

  it("keeps a healthy recorded account at resume without a new decision", async () => {
    const db = openInMemoryDatabase();
    const selector = new AccountSelector({
      pool: pool([{ id: "acct_a", connected: true }]),
      quota: { latest: () => undefined },
      flagshipAccountId: () => null,
      decisions: new DecisionStore(db),
    });
    const result = await selector.reselectForResume("task-1", "acct_a");
    expect(result).toEqual({ accountId: "acct_a", changed: false });
    expect(db.prepare("SELECT COUNT(*) AS n FROM account_decisions").get()).toEqual({ n: 0 });
  });

  it("re-selects a sibling at resume when the recorded account is gone", async () => {
    const db = openInMemoryDatabase();
    db.prepare(
      "INSERT INTO decisions (kind, task_id, provider, model, bucket, reasons_json, at) VALUES ('routing', ?, ?, ?, ?, ?, ?)",
    ).run("task-1", "openai-codex", "gpt-5.5", "medium", "[]", Date.now());
    const selector = new AccountSelector({
      pool: pool([{ id: "acct_b", connected: true }]),
      quota: { latest: () => snapshot([{ accountId: "acct_b", percent: 50 }]) },
      flagshipAccountId: () => null,
      decisions: new DecisionStore(db),
    });
    const result = await selector.reselectForResume("task-1", "acct_removed");
    expect({ accountId: result.accountId, changed: result.changed }).toEqual({
      accountId: "acct_b",
      changed: true,
    });
    // The pick is written only once the resumed conversation is accepted.
    const picks = () =>
      db.prepare("SELECT account_id FROM decisions WHERE kind = 'account'").all() as {
        account_id: string;
      }[];
    expect(picks()).toEqual([]);
    result.record?.();
    expect(picks()).toEqual([{ account_id: "acct_b" }]);
  });

  it("reports a change with no replacement when nothing can serve the resume", async () => {
    const db = openInMemoryDatabase();
    const selector = new AccountSelector({
      pool: pool([]),
      quota: { latest: () => undefined },
      flagshipAccountId: () => null,
      decisions: new DecisionStore(db),
    });
    expect(await selector.reselectForResume("task-1", "acct_removed")).toEqual({ changed: true });
    expect(vi.isMockFunction(selector.selectForSpawn)).toBe(false);
  });
});

/**
 * The cut-off contract (W1 S7): an account withheld by a fact beside its
 * credential - a standing cut-off, a missing client - is out of the running,
 * and the spawn's account row says why, even when it belongs to a provider
 * routing never reached because the pool had already dropped its models.
 */
describe("an account withheld from serving", () => {
  it("is skipped with its reason, and a withheld account elsewhere is named too", async () => {
    const db = openInMemoryDatabase();
    const accounts = pool([
      { id: "acct_held", connected: true, withheld: "refused" },
      { id: "acct_ok", connected: true },
    ]);
    const claude = {
      id: "acct_claude",
      providerId: "anthropic-claude",
      label: "Claude",
      enabled: true,
    };
    const selector = new AccountSelector({
      pool: {
        ...accounts,
        list: (providerId?: string) =>
          providerId === undefined
            ? [...accounts.list(), claude]
            : providerId === claude.providerId
              ? [claude]
              : accounts.list(providerId),
        withheldReason: (accountId) =>
          accountId === claude.id ? "signed_out" : accounts.withheldReason(accountId),
      },
      quota: {
        latest: () =>
          snapshot([
            { accountId: "acct_held", percent: 95 },
            { accountId: "acct_ok", percent: 20 },
          ]),
      },
      flagshipAccountId: () => null,
      decisions: new DecisionStore(db),
    });

    expect(await selector.selectForSpawn("task-1", "openai-codex")).toBe("acct_ok");
    const [row] = db
      .prepare("SELECT reasons_json FROM account_decisions WHERE task_id = ?")
      .all("task-1") as { reasons_json: string }[];
    expect(JSON.parse(row?.reasons_json ?? "[]")).toEqual(
      expect.arrayContaining([
        "skipped acct_held: withheld (refused)",
        "skipped Claude (anthropic-claude): withheld (signed_out)",
      ]),
    );
  });
});

/**
 * A subscription with no quota reading anywhere must still be selectable.
 * Unknown quota is not zero quota - reading it as empty would bench a whole
 * subscription that is probably fine. OpenRouter is the standing example:
 * Infinitary reads no allowance for it.
 */
describe("selecting an account of a provider with no quota reading at all", () => {
  function openRouterPool(ids: string[]): AccountPool & { marked: string[] } {
    const marked: string[] = [];
    return {
      marked,
      list: (providerId?: string) =>
        ids
          .filter(() => providerId === undefined || providerId === "openrouter")
          .map((id) => ({ id, providerId: "openrouter", label: id, enabled: true })),
      pinnedAccount: () => undefined,
      connectedSync: () => true,
      withheldReason: () => undefined,
      markSelected: (accountId) => {
        marked.push(accountId);
      },
    };
  }

  it("still binds one, and records that the choice had no headroom to compare", async () => {
    const db = openInMemoryDatabase();
    const accounts = openRouterPool(["acct_or1", "acct_or2"]);
    const selector = new AccountSelector({
      pool: accounts,
      // The snapshot has no OpenRouter rows at all, because nothing measures it.
      quota: { latest: () => snapshot([]) },
      flagshipAccountId: () => null,
      decisions: new DecisionStore(db),
    });

    const chosen = await selector.selectForSpawn("task-or", "openrouter");
    expect(chosen).toBeDefined();
    expect(accounts.marked).toEqual([chosen]);
    const [row] = db
      .prepare("SELECT account_id, reasons_json FROM account_decisions WHERE task_id = ?")
      .all("task-or") as { account_id: string; reasons_json: string }[];
    expect(row?.account_id).toBe(chosen);
    // The "why this account" record still says something a person can read.
    expect(JSON.parse(row?.reasons_json ?? "[]").length).toBeGreaterThan(0);
  });
});

// The captain's ask: an account serves All projects or only Selected
// projects, and no plan's kind keeps work apart (docs/subscriptions-tab.md,
// "Use on").
describe("AccountSelector keeps to each account's Use on", () => {
  const useOn: Record<string, readonly string[] | undefined> = {
    seat: ["project-acme"],
    max: undefined,
    pro: ["project-home"],
  };
  const projects: Record<string, string> = {
    "task-acme": "project-acme",
    "task-home": "project-home",
    "task-other": "project-other",
  };
  const limited = (pinned?: string) => ({
    ...pool([{ id: "seat" }, { id: "max" }, { id: "pro" }], pinned),
    limitedToSync: (accountId: string) => useOn[accountId],
  });
  const selector = (
    accountPool: AccountPool,
    flagship: string | null,
    percents: (number | undefined)[],
  ) =>
    new AccountSelector({
      pool: accountPool,
      quota: {
        latest: () =>
          snapshot([
            { accountId: "seat", percent: percents[0] },
            { accountId: "max", percent: percents[1] },
            { accountId: "pro", percent: percents[2] },
          ]),
      },
      flagshipAccountId: () => flagship,
      decisions: new DecisionStore(openInMemoryDatabase()),
      projectOf: (taskId) => projects[taskId] ?? null,
    });

  it("binds a task only to an account its project may use, whatever has more room", async () => {
    const accounts = selector(limited(), null, [95, 10, 90]);
    expect(await accounts.selectForSpawn("task-acme", "openai-codex")).toBe("seat");
    expect(await accounts.selectForSpawn("task-home", "openai-codex")).toBe("pro");
    expect(await accounts.selectForSpawn("task-other", "openai-codex")).toBe("max");
  });

  it("never binds a pinned account whose Use on leaves the project out", async () => {
    expect(
      await selector(limited("seat"), null, [95, 10, 0]).selectForSpawn(
        "task-other",
        "openai-codex",
      ),
    ).toBe("max");
  });

  // The rule's spent case: the one allowed account is spent, so the task
  // waits; it binds no left-out account, and routing reads that account spent.
  it("waits on its own spent account rather than use a left-out one", async () => {
    const accounts = selector(limited(), null, [95, 0, 95]);
    expect(await accounts.selectForSpawn("task-other", "openai-codex")).toBeUndefined();
    const placed: PlacedWorkData = {
      work: [],
      samples: [],
      readings: snapshot([
        { accountId: "seat", percent: 95 },
        { accountId: "max", percent: 0 },
        { accountId: "pro", percent: 95 },
      ]).providers,
    };
    expect(accounts.crewAccount("openai-codex", "gpt-5.5", placed, "task-other")).toBe("max");
  });

  it("offers a provider to a task only while an account on it may serve the task's project", () => {
    const only = {
      ...pool([{ id: "seat" }]),
      limitedToSync: (accountId: string) => useOn[accountId],
    };
    const accounts = selector(only, null, [90]);
    expect(accounts.servesProject("openai-codex", "task-acme")).toBe(true);
    expect(accounts.servesProject("openai-codex", "task-home")).toBe(false);
    expect(accounts.servesProject("openai-codex")).toBe(false);
  });

  // The model, not only its provider: an allowed sibling that lists another
  // model does not offer one only a left-out account lists.
  it("offers a task a model only while an account its project may use serves that model", () => {
    const accounts = new AccountSelector({
      pool: limited(),
      quota: { latest: () => snapshot([]) },
      accountModels: () => [
        { accountId: "seat", models: [{ provider: "openai-codex", id: "gpt-6.1-sol" }] },
        { accountId: "max", models: [{ provider: "openai-codex", id: "gpt-5.5" }] },
        { accountId: "pro", models: [{ provider: "openai-codex", id: "gpt-5.5" }] },
      ],
      flagshipAccountId: () => null,
      decisions: new DecisionStore(openInMemoryDatabase()),
      projectOf: (taskId) => projects[taskId] ?? null,
    });
    expect(accounts.servesProject("openai-codex", "task-other", "gpt-6.1-sol")).toBe(false);
    expect(accounts.servesProject("openai-codex", "task-acme", "gpt-6.1-sol")).toBe(true);
    expect(accounts.servesProject("openai-codex", "task-other", "gpt-5.5")).toBe(true);
    // A model no account serves is not Use on's to keep.
    expect(accounts.servesProject("openai-codex", "task-other", "gpt-6.1-luna")).toBe(true);
  });

  it("moves work that ran out only to an account its project may use", () => {
    expect(
      selector(limited(), null, [95, 40, 90]).runOutTarget(
        "openai-codex",
        "max",
        undefined,
        "project-home",
      ),
    ).toBe("pro");
    expect(
      selector(limited(), null, [95, 0, 90]).runOutTarget(
        "openai-codex",
        "max",
        undefined,
        "project-other",
      ),
    ).toBeUndefined();
    // An account with no reading still takes it (INF-8296's plan).
    expect(
      selector(limited(), null, [95, 0, undefined]).runOutTarget(
        "openai-codex",
        "max",
        undefined,
        "project-home",
      ),
    ).toBe("pro");
    // A spent allowance the pool still holds on "pro", whatever its reading says.
    expect(
      selector({ ...limited(), heldSpent: (id) => id === "pro" }, null, [95, 40, 90]).runOutTarget(
        "openai-codex",
        "max",
        undefined,
        "project-home",
      ),
    ).toBeUndefined();
  });

  it("offers the captain room only on an account the waiting work's project may use", () => {
    expect(
      selector(limited(), null, [95, 0, 40]).roomElsewhere("openai-codex", "max", "project-home"),
    ).toBe("pro");
    expect(
      selector(limited(), null, [95, 0, 40]).roomElsewhere("openai-codex", "max", "project-other"),
    ).toBeUndefined();
  });

  it("keeps a resumed task on its account only while that account's Use on still allows it", async () => {
    const accounts = selector(limited(), null, [95, 40, 90]);
    expect(await accounts.reselectForResume("task-acme", "seat")).toEqual({
      accountId: "seat",
      changed: false,
    });
    const moved = await accounts.reselectForResume("task-other", "seat");
    expect(moved.accountId).not.toBe("seat");
  });

  // The same ask: a resume whose only serving account now leaves its project out binds no
  // account and says Use on is why, so the reopen waits instead of opening accountless; one
  // whose provider's account is merely off is not Use on's to wait for.
  it("binds no account at resume once Use on leaves the project its last serving account, and says so", async () => {
    const db = openInMemoryDatabase();
    for (const task of ["task-other", "task-acme"])
      db.prepare(
        "INSERT INTO decisions (kind, task_id, provider, model, bucket, reasons_json, at) VALUES ('routing', ?, ?, ?, ?, ?, ?)",
      ).run(task, "openai-codex", "gpt-5.5", "medium", "[]", Date.now());
    let enabled = true;
    const accounts = new AccountSelector({
      pool: {
        ...pool([{ id: "seat" }]),
        list: (providerId?: string) =>
          providerId === undefined || providerId === "openai-codex"
            ? [{ id: "seat", providerId: "openai-codex", label: "seat", enabled }]
            : [],
        limitedToSync: (accountId: string) => useOn[accountId],
      },
      quota: { latest: () => snapshot([{ accountId: "seat", percent: 90 }]) },
      flagshipAccountId: () => null,
      decisions: new DecisionStore(db),
      projectOf: (taskId) => projects[taskId] ?? null,
    });
    expect(await accounts.reselectForResume("task-other", "seat")).toMatchObject({
      changed: true,
      leftOut: true,
    });
    expect((await accounts.reselectForResume("task-other", "seat")).accountId).toBeUndefined();
    expect((await accounts.reselectForResume("task-acme", "seat")).leftOut).toBeUndefined();
    enabled = false;
    expect(await accounts.reselectForResume("task-other", "seat")).not.toHaveProperty("leftOut");
  });
});
