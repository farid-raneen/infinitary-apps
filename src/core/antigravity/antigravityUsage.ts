import { spawn } from "node:child_process";
import { join } from "node:path";
import {
  ANTIGRAVITY_PROVIDER_ID,
  type AntigravityEnterpriseConfig,
  isAntigravityAdcConfig,
  isUnmeteredAntigravityAccount,
} from "@shared/antigravity";
import { hostEnv } from "../hostEnv";
import { killGroup } from "../jobs/jobManager";
import { windowsJobs } from "../placed/windowsProcesses";
import { hostPlatform } from "../platform";
import type { PushedWindow } from "../quota/pushedQuota";
import { resolveAgyExecutable } from "./agyExecutable";
import { type MiseResolver, resolveAntigravityLaunchContextAsync } from "./antigravityEnterprise";
import {
  buildAgyFolderLaunch,
  cleanAntigravityOwnSignInSlot,
  dropAgyOwnSignInLink,
  hasAntigravityTokenFile,
  linkAgyOwnSignIn,
  prepareAntigravityReadHome,
  removeAntigravityReadHome,
  usageEnv,
} from "./antigravityFolder";
import { type GeminiLimit, parseGeminiLimits, parseUsageReport, spentUntil } from "./usageReport";

export { usageEnv };

/**
 * The Antigravity allowance (INF-7957, the captain's approved plan;
 * docs/antigravity-client.md, "The allowance"). The program's own
 * print-mode usage report (`agy -p /usage --output-format json`) answers
 * without starting a turn, spending any of the plan or leaving a
 * conversation behind, so it is the one read: it runs every five minutes
 * while a crewmate's turn runs on the program and whenever the person opens
 * Subscriptions or presses Recheck allowance, never while the account is
 * signed out and with the program's own automatic update switched off for
 * the run. Nothing here reads the program's saved sign-in or calls Google.
 *
 * A read starts nothing of the person's (#716, INF-10041's lab): the
 * program starts every tool server named in its home's `~/.gemini`, so it
 * runs in a home of the app's own; a signed-out print-mode run opens
 * Google's sign-in in the browser, so the program's `agy usage` subcommand,
 * which exits at once when signed out and opens nothing, goes first; and
 * the program never stops the servers it starts, so each run gets a process
 * group of its own, stopped whole when the run ends.
 */

/** How long the program may take to answer; its own limit, `--print-timeout`, is shorter. */
const REPORT_WAIT_MS = 30_000;

/** How long the sign-in check may take; a signed-out program answers within a second or two. */
const CHECK_WAIT_MS = 15_000;

/** The program's own limit on the report, passed as `--print-timeout`. */
const PRINT_TIMEOUT = "20s";

/** How long a stopped report may take to exit before it is killed. */
export const STOP_GRACE_MS = 2_000;

/** More output than a usage report ever prints: the read stops there. */
const REPORT_OUTPUT_MAX_BYTES = 1024 * 1024;

/** The sign-in check: exits non-zero with no browser when the program has no usable sign-in. */
const USAGE_CHECK_ARGS = ["usage", "--json"] as const;

const USAGE_REPORT_ARGS = [
  "-p",
  "/usage",
  "--output-format",
  "json",
  "--print-timeout",
  PRINT_TIMEOUT,
] as const;

/**
 * The program a read starts, found in the person's own environment; the read
 * adds its arguments. A stand-in replaces it in tests.
 */
export type AgyUsageLaunch = (
  env: NodeJS.ProcessEnv,
) => { command: string; args: string[] } | undefined;

export const defaultAgyUsageLaunch: AgyUsageLaunch = (env) => {
  const command = resolveAgyExecutable(env);
  return command ? { command, args: [] } : undefined;
};

/** What one read found: the plan's windows, or why there are none. */
export type UsageRead =
  /** `limits`: every Gemini limit the report names, of any window (`parseGeminiLimits`). */
  | { status: "ok"; windows: PushedWindow[]; limits?: GeminiLimit[] }
  /** Google Cloud / Gemini Enterprise accounts expose no quota summary in `agy /usage`. */
  | { status: "unmetered" }
  | { status: "missing" }
  | { status: "unreadable"; detail: string };

const NO_QUOTA_SUMMARY_RE = /no quota summary is available for this account/i;

/** Whether `agy -p /usage` answered that this account exposes no quota summary. */
export function isNoQuotaSummaryOutput(stdout: string): boolean {
  return NO_QUOTA_SUMMARY_RE.test(stdout);
}

/**
 * Runs the program's sign-in check and then its usage report once, in a
 * home of the app's own, and reads the report's windows.
 */
export async function readUsageReport(options: {
  launch?: AgyUsageLaunch;
  env?: NodeJS.ProcessEnv;
  /** Optional Gemini Enterprise / Mise configuration for this account. */
  enterprise?: AntigravityEnterpriseConfig;
  /** Optional Mise resolver override for tests. */
  mise?: MiseResolver;
  /** The folder account's `.gemini` directory (`<account>/home/.gemini`); sets HOME/USERPROFILE and file-token storage. */
  geminiDir?: string;
  /** A Terminal-sign-in account's read home (`<account>/usage-home`), made afresh for the read and removed after it. */
  readHome?: string;
  platform?: NodeJS.Platform;
  waitMs?: number;
  now?: () => number;
}): Promise<UsageRead> {
  const baseEnv = options.env ?? hostEnv();
  const platform = options.platform ?? hostPlatform();
  const resolved = await resolveAntigravityLaunchContextAsync(baseEnv, options.enterprise, {
    platform,
    ...(options.mise ? { mise: options.mise } : {}),
  });
  const program = options.launch
    ? options.launch(resolved.env)
    : resolved.executable
      ? { command: resolved.executable, args: [] }
      : undefined;
  if (!program) return { status: "missing" };
  let env: NodeJS.ProcessEnv;
  const useFolder =
    Boolean(options.geminiDir) && resolved.authMode !== "adc" && !resolved.hasExplicitProfileHome;
  if (useFolder && options.geminiDir) {
    env = buildAgyFolderLaunch({
      kind: "usage",
      baseArgs: [],
      geminiDir: options.geminiDir,
      env: resolved.env,
      platform,
    }).env;
  } else if (options.readHome) {
    try {
      prepareAntigravityReadHome(
        options.readHome,
        resolved.tokenEnv.HOME ?? resolved.userHome,
        platform,
      );
      // On agy's own sign-in (or Enterprise profileHome), link tokenEnv's file token if present.
      const readGeminiDir = join(options.readHome, ".gemini");
      if (resolved.skipDefaultTokenLink) cleanAntigravityOwnSignInSlot(readGeminiDir);
      else linkAgyOwnSignIn(readGeminiDir, resolved.tokenEnv, platform);
    } catch (caught) {
      // i18n-exempt: a log detail for developers
      return { status: "unreadable", detail: `read home: ${(caught as Error).message}` };
    }
    env = {
      ...usageEnv(resolved.env),
      HOME: options.readHome,
      ...(platform === "win32" ? { USERPROFILE: options.readHome } : {}),
    };
  } else {
    // i18n-exempt: a log detail for developers
    return { status: "unreadable", detail: "no home of the app's own to read in" };
  }
  try {
    if (resolved.authMode !== "adc") {
      const checked = await runAgy(
        program.command,
        [...program.args, ...USAGE_CHECK_ARGS],
        env,
        CHECK_WAIT_MS,
        resolved.processCwd,
      );
      if (checked instanceof Error) return { status: "unreadable", detail: checked.message };
      if (checked.code !== 0) {
        // i18n-exempt: a log detail for developers
        return { status: "unreadable", detail: `sign-in check exit ${checked.code ?? "signal"}` };
      }
    }
    const output = await runAgy(
      program.command,
      [...program.args, ...USAGE_REPORT_ARGS],
      env,
      options.waitMs ?? REPORT_WAIT_MS,
      resolved.processCwd,
    );
    if (output instanceof Error) return { status: "unreadable", detail: output.message };
    if (isNoQuotaSummaryOutput(output.stdout)) return { status: "unmetered" };
    // i18n-exempt: a log detail for developers
    if (output.code !== 0)
      return { status: "unreadable", detail: `exit ${output.code ?? "signal"}` };
    const windows = parseUsageReport(output.stdout, (options.now ?? Date.now)());
    const limits = parseGeminiLimits(output.stdout);
    // i18n-exempt: a log detail for developers
    return windows
      ? { status: "ok", windows, ...(limits ? { limits } : {}) }
      : { status: "unreadable", detail: "no plan windows" };
  } finally {
    if (!useFolder && options.readHome) {
      dropAgyOwnSignInLink(join(options.readHome, ".gemini"));
      try {
        removeAntigravityReadHome(options.readHome);
      } catch {
        // The next read makes the home afresh.
      }
    }
  }
}

/**
 * Runs the program once in a process group of its own (on Windows, a job of
 * its own) and answers its exit code and output. When the run ends, by
 * its answer, its time limit or its output limit, the group is stopped whole.
 */
function runAgy(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  waitMs: number,
  cwd?: string,
): Promise<{ code: number | null; stdout: string } | Error> {
  const windows = hostPlatform() === "win32";
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        env,
        ...(cwd ? { cwd } : {}),
        stdio: ["ignore", "pipe", "ignore"],
        detached: !windows,
        windowsHide: true,
      });
    } catch (caught) {
      resolve(caught as Error);
      return;
    }
    // The program may start a tool server before it joins its job; `lead`
    // puts what it already started in the job too. Its answer, the birth of
    // the program that leads the job, ties every later stop to this run.
    const group: RunGroup = {
      child,
      windows,
      led: windows && child.pid ? windowsJobs.lead(child.pid) : undefined,
    };
    let stdout = "";
    let bytes = 0;
    // A program that ignores SIGTERM is killed, and the read ends then even
    // when a program it started still holds its output open: "close" waits
    // for every holder of the pipe, so the pipe is let go here.
    let hard: NodeJS.Timeout | undefined;
    const stop = () => {
      stopGroup(group, "SIGTERM");
      hard ??= setTimeout(() => {
        stopGroup(group, "SIGKILL");
        child.stdout?.destroy();
        resolve({ code: null, stdout });
      }, STOP_GRACE_MS);
      hard.unref?.();
    };
    const timer = setTimeout(stop, waitMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > REPORT_OUTPUT_MAX_BYTES) {
        stop();
        return;
      }
      stdout += chunk.toString("utf8");
    });
    child.once("error", (caught) => {
      clearTimeout(timer);
      clearTimeout(hard);
      resolve(caught);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      clearTimeout(hard);
      endLeftovers(group);
      resolve({ code, stdout });
    });
  });
}

type RunGroup = {
  child: ReturnType<typeof spawn>;
  windows: boolean;
  /** On Windows, the birth `WindowsJobs.lead` answered: the run leads a job of its own. */
  led: string | undefined;
};

/**
 * Stops the run's group. On Windows it ends the job this run leads, by the
 * leader's birth, since Windows may already have given an exited program's
 * number to another program or another owner's job; with no job of its own,
 * or one Windows would not end, only a program that has not exited is ended,
 * with its tree.
 */
function stopGroup(group: RunGroup, signal: NodeJS.Signals): void {
  if (!group.windows) {
    killGroup(group, signal);
    return;
  }
  const pid = group.child.pid;
  if (pid && group.led !== undefined && windowsJobs.end(pid, group.led)) return;
  if (group.child.exitCode === null && group.child.signalCode === null) {
    killGroup(group, signal);
  }
}

/**
 * The program never stops the tool servers it started, even when it exits
 * on its own, and one that ignores its closed input outlives it, so what is
 * left in its group is stopped as the run ends, and killed if it lingers.
 * Windows has no gentler stop, so the run's own job is ended whole at once.
 */
function endLeftovers(group: RunGroup): void {
  if (group.windows) {
    const pid = group.child.pid;
    if (pid && group.led !== undefined) windowsJobs.end(pid, group.led);
    return;
  }
  killGroup(group, "SIGTERM");
  setTimeout(() => killGroup(group, "SIGKILL"), STOP_GRACE_MS).unref?.();
}

/** How often the allowance is read while work runs on the program. */
export const WORKING_READ_MS = 5 * 60_000;

export type AntigravityAccount = {
  id: string;
  enabled: boolean;
  signedOut: boolean;
  geminiDir?: string;
  readHome?: string;
  enterprise?: AntigravityEnterpriseConfig;
  plan?: string;
};

function isUnmetered(account: AntigravityAccount): boolean {
  return isUnmeteredAntigravityAccount({
    antigravityEnterprise: account.enterprise,
    plan: account.plan,
  });
}

export type AntigravityAllowanceDeps = {
  /**
   * The connected Antigravity accounts, each with whether a session found it
   * signed out, its folder when own-folder and the home a Terminal-sign-in
   * account's read runs in.
   */
  accounts: () => AntigravityAccount[];
  /**
   * The active Antigravity account's id (`AccountVault.pin`), or undefined when
   * none is active. When omitted (single-account unit tests), the first
   * enabled signed-in account stands in as active.
   */
  activeAccountId?: () => string | undefined;
  /** Keeps one window's reading for the account (`PushedQuotaStore.record`). */
  record: (accountId: string, window: PushedWindow) => void;
  /** Replaces all windows for the account (`PushedQuotaStore.replace`), pruning vanished ones. */
  replace?: (accountId: string, windows: readonly PushedWindow[]) => void;
  /** Clears any stale windows for an account when `/usage` reports no quota summary (`PushedQuotaStore.forget`). */
  forget?: (accountId: string) => void;
  /**
   * Whether the account keeps going on credits / PAYG overage past its
   * included quota (`AccountVault.keepsGoingOnCredits`): when true, `spentUntil`
   * returns undefined so 0% included quota does not trip a `no_headroom` hold.
   */
  keepsGoingOnCredits?: (accountId: string) => boolean;
  /**
   * Called once per successful reading after its windows are recorded, so a
   * hold can end when room returns: `limits` holds every Gemini limit the
   * report named, the five-hour one too, when the read gave them.
   */
  onReading?: (
    accountId: string,
    windows: readonly PushedWindow[],
    limits?: readonly GeminiLimit[],
  ) => void;
  /** A background read (working turn or active run-out) kept a new reading, so the shown allowance can move. */
  onWorkingRead?: () => void;
  /** Called when a folder account's token file is missing before a usage read starts. */
  onSignedOut?: (accountId: string) => void;
  /** Optional stand-in launcher passed to the default `readUsageReport` when `read` is omitted. */
  launch?: AgyUsageLaunch;
  read?: (account?: AntigravityAccount) => Promise<UsageRead>;
  now?: () => number;
  /** Starts a repeating timer and answers how to stop it; a stand-in replaces it in tests. */
  every?: (run: () => void, ms: number) => () => void;
};

const defaultEvery = (run: () => void, ms: number) => {
  const timer = setInterval(run, ms);
  timer.unref?.();
  return () => clearInterval(timer);
};

/**
 * Reads the Antigravity allowance:
 * - While work runs on any non-ADC Antigravity account, reads each actively
 *   running account every five minutes (and at turn start when five minutes
 *   have passed since its last read), deduplicated per account.
 * - On the person's press (opening Intelligence, Refresh, or finishing a
 *   sign-in), reads every enabled signed-in non-ADC Antigravity account, active
 *   first, one at a time.
 * - When an account runs out (`no_headroom`), reads the other enabled
 *   signed-in non-ADC accounts once for that run-out episode so fallback and
 *   switch cards can pick one with room.
 * Only one `agy -p /usage` process runs at a time.
 */
export class AntigravityAllowance {
  private pressInFlight: Promise<boolean> | undefined;
  private activeInFlight: Promise<boolean> | undefined;
  private readonly workingInFlight = new Map<string, Promise<boolean>>();
  private queue: Promise<void> | undefined;
  private lastReadAt: number | undefined;
  private readonly lastReadAtByAccount = new Map<string, number>();
  private running = 0;
  private readonly runningByAccount = new Map<string, number>();
  private stopTimer: (() => void) | undefined;
  /** Active account ids whose current run-out episode already read other accounts. */
  private readonly runOutRead = new Set<string>();

  constructor(private readonly deps: AntigravityAllowanceDeps) {}

  /**
   * Opening Subscriptions, pressing Refresh / Recheck allowance, or finishing
   * a sign-in: read every enabled signed-in Antigravity account once, active
   * first, sequentially. True when at least one new reading was kept.
   */
  onPress(): Promise<boolean> {
    if (this.pressInFlight) return this.pressInFlight;
    const targets = this.orderedCandidates();
    if (targets.length === 0) return Promise.resolve(false);
    const activeId = this.activeId();
    const run = this.enqueue(async () => {
      let keptAny = false;
      for (const account of targets) {
        const kept = await this.readOne(account);
        if (kept) {
          keptAny = true;
          const now = (this.deps.now ?? Date.now)();
          this.lastReadAtByAccount.set(account.id, now);
          if (activeId === undefined || account.id === activeId) {
            this.lastReadAt = now;
          }
        }
      }
      return keptAny;
    }).finally(() => {
      if (this.pressInFlight === run) this.pressInFlight = undefined;
    });
    this.pressInFlight = run;
    return run;
  }

  /**
   * The active Antigravity account ran out (`no_headroom`): read the other
   * enabled signed-in Antigravity accounts once for this run-out episode so
   * the switch card can name one with room. Returns true when at least one
   * new reading was kept.
   */
  onActiveRunOut(activeAccountId: string): Promise<boolean> {
    if (this.runOutRead.has(activeAccountId)) return Promise.resolve(false);
    this.runOutRead.add(activeAccountId);
    const others = this.deps
      .accounts()
      .filter(
        (candidate) =>
          candidate.enabled &&
          !candidate.signedOut &&
          !isUnmetered(candidate) &&
          candidate.id !== activeAccountId,
      );
    if (others.length === 0) return Promise.resolve(false);
    return this.enqueue(async () => {
      let keptAny = false;
      for (const account of others) {
        if (await this.readOne(account)) keptAny = true;
      }
      if (keptAny) this.deps.onWorkingRead?.();
      return keptAny;
    });
  }

  /**
   * A turn on the account ended the way the program ends a failed one: read
   * that account now and answer when its spent Gemini allowance resets
   * (`spentUntil`), or undefined when the reading shows room, names no reset
   * ahead, cannot be taken, or the account keeps going on credits/PAYG overage.
   * Only the reading decides, never the turn's words.
   */
  spentUntil(accountId: string): Promise<number | undefined> {
    if (this.deps.keepsGoingOnCredits?.(accountId)) return Promise.resolve(undefined);
    const account = this.deps
      .accounts()
      .find((candidate) => candidate.id === accountId && candidate.enabled && !candidate.signedOut);
    if (!account || isUnmetered(account)) return Promise.resolve(undefined);
    return this.enqueue(async () => {
      const read = await this.readOnce(account);
      if (!read) return undefined;
      const now = (this.deps.now ?? Date.now)();
      this.lastReadAtByAccount.set(account.id, now);
      if (this.activeCandidate()?.id === accountId) this.lastReadAt = now;
      this.deps.onWorkingRead?.();
      return spentUntil(read.limits ?? limitsOf(read.windows), now);
    });
  }

  /** Clears the run-out read guard once an account is no longer cut off with `no_headroom`. */
  clearRunOut(accountId: string): void {
    this.runOutRead.delete(accountId);
  }

  /**
   * A turn on the program started (true) or ended (false), optionally naming
   * the account running it. While any turn runs, each running non-ADC account's
   * allowance is read every five minutes (and at turn start when five minutes
   * have passed since its last read). When `accountId` is omitted, falls back
   * to the active account for single-account callers.
   */
  onTurn(running: boolean, accountId?: string): void {
    if (!running) {
      if (accountId) {
        const next = Math.max(0, (this.runningByAccount.get(accountId) ?? 0) - 1);
        if (next === 0) this.runningByAccount.delete(accountId);
        else this.runningByAccount.set(accountId, next);
      }
      this.running = Math.max(0, this.running - 1);
      if (this.running === 0) {
        this.stopTimer?.();
        this.stopTimer = undefined;
      }
      return;
    }
    this.running += 1;
    if (accountId) {
      this.runningByAccount.set(accountId, (this.runningByAccount.get(accountId) ?? 0) + 1);
    }
    if (this.running === 1) {
      this.stopTimer = (this.deps.every ?? defaultEvery)(() => this.workingRead(), WORKING_READ_MS);
    }
    const now = (this.deps.now ?? Date.now)();
    if (accountId) {
      const last = this.lastReadAtByAccount.get(accountId);
      if (last === undefined || now - last >= WORKING_READ_MS) {
        this.workingReadAccount(accountId);
      }
    } else if (this.running === 1) {
      if (this.lastReadAt === undefined || now - this.lastReadAt >= WORKING_READ_MS) {
        this.workingRead();
      }
    }
  }

  private workingRead(): void {
    if (this.runningByAccount.size > 0) {
      for (const accountId of this.runningByAccount.keys()) {
        this.workingReadAccount(accountId);
      }
      return;
    }
    void this.readActive().then((kept) => {
      if (kept) this.deps.onWorkingRead?.();
    });
  }

  private workingReadAccount(accountId: string): void {
    if (this.workingInFlight.has(accountId)) return;
    const account = this.deps
      .accounts()
      .find(
        (candidate) =>
          candidate.id === accountId &&
          candidate.enabled &&
          !candidate.signedOut &&
          !isUnmetered(candidate),
      );
    if (!account) return;
    const run = this.enqueue(async () => {
      const kept = await this.readOne(account);
      if (kept) {
        const now = (this.deps.now ?? Date.now)();
        this.lastReadAtByAccount.set(account.id, now);
        if (this.activeCandidate()?.id === account.id) this.lastReadAt = now;
      }
      return kept;
    })
      .then((kept) => {
        if (kept) this.deps.onWorkingRead?.();
        return kept;
      })
      .finally(() => {
        if (this.workingInFlight.get(accountId) === run) this.workingInFlight.delete(accountId);
      });
    this.workingInFlight.set(accountId, run);
  }

  private activeId(): string | undefined {
    return this.deps.activeAccountId ? this.deps.activeAccountId() : undefined;
  }

  private activeCandidate(): AntigravityAccount | undefined {
    const enabled = this.deps
      .accounts()
      .filter((candidate) => candidate.enabled && !candidate.signedOut);
    if (!this.deps.activeAccountId) return enabled[0];
    const active = this.deps.activeAccountId();
    return active ? enabled.find((candidate) => candidate.id === active) : undefined;
  }

  private orderedCandidates(): AntigravityAccount[] {
    const enabled = this.deps
      .accounts()
      .filter((candidate) => candidate.enabled && !candidate.signedOut && !isUnmetered(candidate));
    const active = this.activeId();
    if (!active) return enabled;
    return [
      ...enabled.filter((candidate) => candidate.id === active),
      ...enabled.filter((candidate) => candidate.id !== active),
    ];
  }

  private readActive(): Promise<boolean> {
    if (this.activeInFlight) return this.activeInFlight;
    const account = this.activeCandidate();
    if (!account || isUnmetered(account)) return Promise.resolve(false);
    const run = this.enqueue(async () => {
      const kept = await this.readOne(account);
      if (kept) this.lastReadAt = (this.deps.now ?? Date.now)();
      return kept;
    }).finally(() => {
      if (this.activeInFlight === run) this.activeInFlight = undefined;
    });
    this.activeInFlight = run;
    return run;
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue ? this.queue.then(work, work) : work();
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.queue = tail;
    void tail.finally(() => {
      if (this.queue === tail) this.queue = undefined;
    });
    return run;
  }

  private async readOne(account: AntigravityAccount): Promise<boolean> {
    return (await this.readOnce(account)) !== undefined;
  }

  /** One read of the account, its windows recorded and told; undefined when it kept nothing. */
  private async readOnce(
    account: AntigravityAccount,
  ): Promise<Extract<UsageRead, { status: "ok" }> | undefined> {
    const isAdc = isAntigravityAdcConfig(account.enterprise);
    const hasProfileHome = Boolean(account.enterprise?.profileHome?.trim());
    if (
      !isAdc &&
      !hasProfileHome &&
      account.geminiDir &&
      !hasAntigravityTokenFile(account.geminiDir)
    ) {
      this.deps.onSignedOut?.(account.id);
      return undefined;
    }
    const read = await (
      this.deps.read ??
      (() =>
        readUsageReport({
          geminiDir: !isAdc && !hasProfileHome ? account.geminiDir : undefined,
          readHome: account.readHome,
          ...(account.enterprise ? { enterprise: account.enterprise } : {}),
          ...(this.deps.launch ? { launch: this.deps.launch } : {}),
        }))
    )(account).catch(
      // i18n-exempt: a log detail for developers
      (): UsageRead => ({ status: "unreadable", detail: "the read failed" }),
    );
    if (read.status === "unmetered") {
      this.deps.forget?.(account.id);
      this.deps.onWorkingRead?.();
      return undefined;
    }
    if (read.status !== "ok") return undefined;
    if (this.deps.replace) {
      this.deps.replace(account.id, read.windows);
    } else {
      for (const window of read.windows) this.deps.record(account.id, window);
    }
    this.deps.onReading?.(account.id, read.windows, read.limits);
    return read;
  }
}

/** The vault accounts the allowance reads for. */
export function antigravityAccounts(
  list: () => { id: string; providerId: string; enabled: boolean }[],
  signedOut: (accountId: string) => boolean,
  geminiDir?: (accountId: string) => string | undefined,
  readHome?: (accountId: string) => string | undefined,
  enterprise?: (accountId: string) => AntigravityEnterpriseConfig | undefined,
  plan?: (accountId: string) => string | undefined,
): () => AntigravityAccount[] {
  return () =>
    list()
      .filter((account) => account.providerId === ANTIGRAVITY_PROVIDER_ID)
      .map((account) => {
        const ent = enterprise?.(account.id);
        const tier = plan?.(account.id);
        const dir =
          isAntigravityAdcConfig(ent) || ent?.profileHome?.trim()
            ? undefined
            : geminiDir?.(account.id);
        const home = dir ? undefined : readHome?.(account.id);
        return {
          id: account.id,
          enabled: account.enabled,
          signedOut: signedOut(account.id),
          ...(dir ? { geminiDir: dir } : {}),
          ...(home ? { readHome: home } : {}),
          ...(ent ? { enterprise: ent } : {}),
          ...(tier ? { plan: tier } : {}),
        };
      });
}

/** A reading's limits when its read named none of its own: its windows' own left and reset. */
function limitsOf(windows: readonly PushedWindow[]): GeminiLimit[] {
  return windows.flatMap((window) =>
    window.utilization === undefined
      ? []
      : [
          {
            leftPercent: Math.max(0, Math.min(100, 100 * (1 - window.utilization))),
            ...(window.resetsAt !== undefined ? { resetsAt: window.resetsAt } : {}),
          },
        ],
  );
}
