import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { familyOf, groupOf, parseUsageGroups, parseUsageReport, spentHold } from "./usageReport";

/**
 * Intent: INF-3776's approved plan and #982's (INF-11388, part 1) - the
 * Antigravity allowance shows each model group's weekly limit from the
 * program's own usage report as its own meter, and a report it cannot read
 * shows no reading rather than a wrong one.
 * The fixture is the program's real answer to
 * `agy -p /usage --output-format json`, with its conversation id replaced.
 */

const REPORT = readFileSync("tests/fixtures/antigravity/usage-report.json", "utf8");
const REPORT_5H = readFileSync("tests/fixtures/antigravity/usage-report-5h.json", "utf8");
const NOW = Date.parse("2026-11-12T05:40:00Z");

describe("the Antigravity usage report", () => {
  it("reads each group's weekly limit as a window scoped to the group's families", () => {
    const windows = parseUsageReport(REPORT, NOW);

    expect(windows).toEqual([
      {
        windowId: "model:gemini:7d",
        status: "allowed",
        utilization: expect.closeTo(1 - 0.9783080220222473),
        resetsAt: Date.parse("2026-11-19T02:32:13Z"),
        at: NOW,
      },
      {
        windowId: "model:claude+gpt:7d",
        status: "allowed",
        utilization: 0,
        resetsAt: Date.parse("2026-11-19T05:53:45Z"),
        at: NOW,
      },
    ]);
  });

  it("reads which families each group names, from its name and its list of models", () => {
    expect(parseUsageGroups(REPORT)).toEqual([
      {
        name: "Gemini Models",
        families: ["gemini"],
        limits: [{ leftPercent: 97.83080220222473, resetsAt: Date.parse("2026-11-19T02:32:13Z") }],
      },
      {
        name: "Claude and GPT models",
        families: ["claude", "gpt"],
        limits: [{ leftPercent: 100, resetsAt: Date.parse("2026-11-19T05:53:45Z") }],
      },
    ]);
  });

  it("puts a model in the group that names its family, and one no group names in none", () => {
    const groups = parseUsageGroups(REPORT) ?? [];
    expect(groupOf({ id: "claude-opus-5-5" }, groups)?.name).toBe("Claude and GPT models");
    expect(groupOf({ id: "gpt-oss-120b" }, groups)?.name).toBe("Claude and GPT models");
    expect(groupOf({ id: "gemini-4-hydrogen" }, groups)?.name).toBe("Gemini Models");
    expect(groupOf({ id: "llama-5" }, groups)).toBeUndefined();
    expect(familyOf({ id: "Claude-Sonnet-5-5" })).toBe("claude");
  });

  it("reads each group's five-hour and weekly limits when the plan reports both", () => {
    const now = Date.parse("2026-12-25T15:27:00Z");
    const windows = parseUsageReport(REPORT_5H, now);

    expect(windows).toEqual([
      {
        windowId: "model:gemini:7d",
        status: "allowed",
        utilization: expect.closeTo(1 - 0.8990135192871094),
        resetsAt: Date.parse("2026-12-28T07:58:22Z"),
        at: now,
      },
      {
        windowId: "model:gemini:5h",
        status: "allowed",
        utilization: expect.closeTo(1 - 0.8835504055023193),
        resetsAt: Date.parse("2026-12-25T19:17:36Z"),
        at: now,
      },
      {
        windowId: "model:claude+gpt:7d",
        status: "allowed",
        utilization: 0,
        at: now,
      },
      {
        windowId: "model:claude+gpt:5h",
        status: "allowed",
        utilization: 0,
        at: now,
      },
    ]);
  });

  it("reads a spent five-hour limit as refused while keeping the weekly window", () => {
    const now = Date.parse("2026-12-25T15:27:00Z");
    const spent = REPORT_5H.replace("0.8835504055023193", "0");

    expect(parseUsageReport(spent, now)).toContainEqual(
      expect.objectContaining({
        windowId: "model:gemini:5h",
        status: "rejected",
        utilization: 1,
        resetsAt: Date.parse("2026-12-25T19:17:36Z"),
      }),
    );
    expect(parseUsageReport(spent, now)).toContainEqual(
      expect.objectContaining({ windowId: "model:gemini:7d", status: "allowed" }),
    );
  });

  it("reads a spent group's limit as refused, leaving the other group's", () => {
    const spent = REPORT.replace("0.9783080220222473", "0");

    expect(parseUsageReport(spent, NOW)).toEqual([
      expect.objectContaining({ windowId: "model:gemini:7d", status: "rejected", utilization: 1 }),
      expect.objectContaining({ windowId: "model:claude+gpt:7d", status: "allowed" }),
    ]);
  });

  it("reads nothing from an answer that is not the usage report", () => {
    expect(parseUsageReport("", NOW)).toBeUndefined();
    expect(parseUsageReport("Please sign in", NOW)).toBeUndefined();
    const noGroups = JSON.parse(REPORT);
    noGroups.command.data.groups = [];
    expect(parseUsageReport(JSON.stringify(noGroups), NOW)).toBeUndefined();
    expect(parseUsageGroups(JSON.stringify(noGroups))).toBeUndefined();
  });

  it("reads nothing, rather than throwing, when the groups or their limits are not lists", () => {
    // A malformed report keeps the last reading: it must never break the read.
    const groupsNotList = JSON.parse(REPORT);
    groupsNotList.command.data.groups = { gemini: true };
    expect(parseUsageReport(JSON.stringify(groupsNotList), NOW)).toBeUndefined();
    const bucketsNotList = JSON.parse(REPORT);
    for (const group of bucketsNotList.command.data.groups) group.buckets = { weekly: 0.5 };
    expect(parseUsageReport(JSON.stringify(bucketsNotList), NOW)).toBeUndefined();
  });

  it("leaves out a window whose name it does not know, even one an object carries itself", () => {
    // A window id goes to the quota store as text; only "5h" and "weekly" are known.
    const unknown = JSON.parse(REPORT);
    for (const group of unknown.command.data.groups) {
      group.buckets = ["constructor", "toString", "five_hour"].map((window) => ({
        ...group.buckets[0],
        window,
      }));
    }
    expect(parseUsageReport(JSON.stringify(unknown), NOW)).toBeUndefined();
  });
});

/**
 * Intent: INF-14321 and #982's approved plan (INF-11388, part 1): a reached
 * limit holds only when the program's own usage report shows a limit with
 * nothing left and its reset still ahead, until the latest such reset,
 * whatever the limit's window is called; and a spent limit in one model
 * group never holds a model of another group. A model a group names is held
 * on its own group's limits alone, with that group's name; a model no group
 * names is held on the account, on every group's limits.
 *
 * A bounded check over the program's real capture: every report in which
 * one group holds up to two limits and the other up to one, either way
 * round, over each kind of left and reset the report can carry, and every
 * model of each group's family and of none.
 */
describe("what a spent Antigravity limit holds", () => {
  const LEFT: unknown[] = [0, -0.01, 0.5, "0"];
  const RESET: (number | string | undefined)[] = [
    NOW,
    NOW + 2 * 3_600_000,
    NOW + 100 * 3_600_000,
    "soon",
  ];
  const WINDOW = ["weekly", "five-hour-as-yet-unseen"];
  type Limit = { left: unknown; reset: number | string | undefined; window: string };
  const LIMITS: Limit[] = LEFT.flatMap((left) =>
    RESET.flatMap((reset) => WINDOW.map((window) => ({ left, reset, window }))),
  );
  const UP_TO_ONE: Limit[][] = [[], ...LIMITS.map((limit) => [limit])];
  const UP_TO_TWO: Limit[][] = [...UP_TO_ONE];
  for (const first of LIMITS) for (const second of LIMITS) UP_TO_TWO.push([first, second]);
  const MODELS: { id: string; group: 0 | 1 | undefined }[] = [
    { id: "gemini-4-hydrogen", group: 0 },
    { id: "claude-opus-5-5", group: 1 },
    { id: "gpt-oss-120b", group: 1 },
    { id: "llama-5", group: undefined },
  ];

  function bucket(limit: Limit) {
    return {
      id: "bucket",
      name: "Limit Remaining",
      window: limit.window,
      ...(limit.left !== undefined ? { remaining_fraction: limit.left } : {}),
      ...(limit.reset === undefined
        ? {}
        : {
            reset_time:
              typeof limit.reset === "number"
                ? new Date(limit.reset).toISOString().replace(".000Z", "Z")
                : limit.reset,
          }),
    };
  }

  function report(groups: [Limit[], Limit[]]) {
    const value = JSON.parse(REPORT);
    value.command.data.groups[0].buckets = groups[0].map(bucket);
    value.command.data.groups[1].buckets = groups[1].map(bucket);
    return JSON.stringify(value);
  }

  /** The latest reset, worked out from the case's own values: a numeric left at or below zero, a time reset after now. */
  function latest(limits: readonly Limit[]): number | undefined {
    const resets = limits.flatMap((limit) =>
      typeof limit.left === "number" &&
      limit.left <= 0 &&
      typeof limit.reset === "number" &&
      limit.reset > NOW
        ? [limit.reset]
        : [],
    );
    return resets.length > 0 ? Math.max(...resets) : undefined;
  }

  const NAMES = ["Gemini Models", "Claude and GPT models"];

  it("holds a model on its own group's spent limits alone, and one no group names on the account", () => {
    let cases = 0;
    for (const [big, small] of [
      [0, 1],
      [1, 0],
    ] as const) {
      for (const many of UP_TO_TWO) {
        for (const few of UP_TO_ONE) {
          const groups: [Limit[], Limit[]] = [[], []];
          groups[big] = many;
          groups[small] = few;
          const read = parseUsageGroups(report(groups)) ?? [];
          for (const model of MODELS) {
            const answer = spentHold(read, { id: model.id }, NOW);
            const own = model.group;
            const resetsAt =
              own === undefined ? latest([...groups[0], ...groups[1]]) : latest(groups[own]);
            const want =
              resetsAt === undefined
                ? undefined
                : own === undefined
                  ? { resetsAt }
                  : { resetsAt, limit: NAMES[own] };
            if (JSON.stringify(answer) !== JSON.stringify(want)) {
              throw new Error(
                `${JSON.stringify({ groups, model })} answered ${JSON.stringify(answer)}`,
              );
            }
            cases += 1;
          }
        }
      }
    }
    expect(cases).toBe(2 * UP_TO_TWO.length * UP_TO_ONE.length * MODELS.length);
  });
});
