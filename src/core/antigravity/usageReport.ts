import type { PushedWindow } from "../quota/pushedQuota";

/**
 * Reads the Antigravity program's print-mode usage report
 * (`agy -p /usage --output-format json`): one JSON document whose
 * `command.data.groups` each name a family of models and hold its limits
 * (`buckets`), each with a `window` ("5h" or "weekly"), the
 * `remaining_fraction` of it and its `reset_time`. Only the Gemini group
 * counts, since crewmates run on Gemini models only; its five-hour and
 * weekly limits become the `five_hour` and `seven_day` plan windows the
 * rest of the app already reads (docs/quota.md). A limit of another length
 * is left out, and a report with no Gemini limit, or one whose groups or
 * limits are not lists, reads as nothing, never as an empty allowance, so
 * the last reading stays.
 */
export function parseUsageReport(stdout: string, now: number): PushedWindow[] | undefined {
  const report = parse(stdout);
  if (report?.command?.name !== "usage") return undefined;
  const windows = new Map<string, PushedWindow>();
  const groups = report.command.data?.groups;
  for (const group of (Array.isArray(groups) ? groups : []) as (Group | null)[]) {
    if (typeof group?.name !== "string" || !/gemini/i.test(group.name)) continue;
    for (const bucket of Array.isArray(group.buckets) ? group.buckets : []) {
      const window = readBucket(bucket, now);
      if (window && !windows.has(window.windowId)) windows.set(window.windowId, window);
    }
  }
  return windows.size > 0 ? [...windows.values()] : undefined;
}

/**
 * One Gemini limit the report names, whatever its window: how much of it is
 * left, as a percent, and when it resets. Paid Google AI plans add a
 * five-hour limit beside the weekly one, under a window name no report this
 * app has seen yet, so a limit is kept here by its numbers alone.
 */
export type GeminiLimit = { leftPercent: number; resetsAt?: number };

/**
 * Every limit in the report's Gemini group, of any window, or undefined when
 * the report names none (as `parseUsageReport` reads nothing from it).
 */
export function parseGeminiLimits(stdout: string): GeminiLimit[] | undefined {
  const report = parse(stdout);
  if (report?.command?.name !== "usage") return undefined;
  const limits: GeminiLimit[] = [];
  const groups = report.command.data?.groups;
  for (const group of (Array.isArray(groups) ? groups : []) as (Group | null)[]) {
    if (typeof group?.name !== "string" || !/gemini/i.test(group.name)) continue;
    for (const value of Array.isArray(group.buckets) ? group.buckets : []) {
      if (typeof value !== "object" || value === null) continue;
      const bucket = value as Bucket;
      const remaining = bucket.remaining_fraction;
      if (typeof remaining !== "number" || !Number.isFinite(remaining)) continue;
      const resetsAt =
        typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : Number.NaN;
      limits.push({
        leftPercent: 100 * Math.min(1, Math.max(0, remaining)),
        ...(Number.isNaN(resetsAt) ? {} : { resetsAt }),
      });
    }
  }
  return limits.length > 0 ? limits : undefined;
}

/**
 * When the account's Gemini allowance comes back, by its own report: the
 * latest reset among the limits with nothing left whose reset is still
 * ahead, since work runs again only once each spent limit has reset.
 * Undefined while every limit has room, or a spent one names no reset ahead,
 * so there is nothing to end a hold.
 */
export function spentUntil(limits: readonly GeminiLimit[], now: number): number | undefined {
  let until: number | undefined;
  for (const limit of limits) {
    if (limit.leftPercent > 0 || limit.resetsAt === undefined || limit.resetsAt <= now) continue;
    until = Math.max(until ?? 0, limit.resetsAt);
  }
  return until;
}

type Group = { name?: unknown; buckets?: unknown };

type Bucket = { window?: unknown; remaining_fraction?: unknown; reset_time?: unknown };

type UsageReport = {
  command?: {
    name?: unknown;
    data?: { groups?: unknown };
  };
};

function parse(stdout: string): UsageReport | undefined {
  try {
    const value: unknown = JSON.parse(stdout);
    return typeof value === "object" && value !== null ? (value as UsageReport) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The program's window names, as the plan windows the app reads. A Map, so
 * a name such as "constructor" finds nothing rather than an object's own
 * inherited member.
 */
const WINDOWS: ReadonlyMap<string, string> = new Map([
  ["5h", "five_hour"],
  ["weekly", "seven_day"],
]);

function readBucket(value: unknown, now: number): PushedWindow | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const bucket = value as Bucket;
  if (typeof bucket.window !== "string") return undefined;
  const windowId = WINDOWS.get(bucket.window);
  const remaining = bucket.remaining_fraction;
  if (!windowId || typeof remaining !== "number" || !Number.isFinite(remaining)) return undefined;
  const utilization = Math.min(1, Math.max(0, 1 - remaining));
  const resetsAt =
    typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : Number.NaN;
  return {
    windowId,
    status: utilization >= 1 ? "rejected" : "allowed",
    utilization,
    ...(Number.isNaN(resetsAt) ? {} : { resetsAt }),
    at: now,
  };
}
