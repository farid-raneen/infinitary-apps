import { createHash } from "node:crypto";
import { join } from "node:path";
import { type AntigravityEnterpriseConfig, isConsumerAntigravityTier } from "@shared/antigravity";
import type { ShellAuditBody } from "@shared/auditEvents";
import type { CutOff } from "@shared/authFailure";
import type { FmUsage } from "@shared/events";
import { FIRSTMATE_SESSION_ID } from "@shared/firstmateSession";
import * as m from "@shared/i18n/messages.generated";
import type { ReasoningCapabilities } from "@shared/modelSlots";
import { keepsOneAccount } from "@shared/providers";
import type { Reasoning } from "@shared/reasoning";
import { hostEnv, withTaskShell } from "../hostEnv";
import type { ServedInstructions, ServedState } from "../orchestrator/seat";
import { processRoots } from "../placed/processRoots";
import { hostPlatform } from "../platform";
import { stageRunbookSkills } from "../runbooks/runbooks";
import { modelTurnsErrorMessage, outputCapErrorMessage } from "../session/bounds";
import type {
  ControlProfile,
  ModelSession,
  SessionEvent,
  SessionImage,
  SessionResume,
  SessionSpec,
  ThinkingLevel,
} from "../session/session";
import { ShellCalls } from "../session/shellCalls";
import { claimStagingFolder, type StagingFolder } from "../session/stagingFolders";
import { CLAUDE_SEAT_TOOL_SERVER } from "../storage/sessionReader";
import { asTaskProgram } from "../taskPrograms";
import { ACP_AUTH_REQUIRED, AcpConnection, AcpError, AcpTimeout, isRecord } from "./acpConnection";
import {
  antigravityModelRefusal,
  chooseAntigravityModel,
  contentText,
  isOfferedAntigravityModel,
  type ModelChoice,
  modelChoiceOf,
  type OfferedModel,
  openingThinking,
  type ThinkingChoice,
  thinkingCapabilitiesOf,
  thinkingChoiceOf,
  toolArgsOf,
  toolNameOf,
  toolResultText,
  usageOf,
  versionAtLeast,
  versionOf,
} from "./acpReading";
import { AcpToolServer } from "./acpToolServer";
import { resolveAgyExecutable } from "./agyExecutable";
import { type MiseResolver, resolveAntigravityLaunchContextAsync } from "./antigravityEnterprise";
import {
  applyAntigravityLink,
  buildAgyFolderLaunch,
  cleanAntigravityOwnSignInSlot,
  dropAgyOwnSignInLink,
  hasAntigravityTokenFile,
  linkAgyOwnSignIn,
  unlinkAntigravityToken,
} from "./antigravityFolder";
import {
  ANTIGRAVITY_SEAT_AGENT,
  antigravityCrewHome,
  writeAntigravitySeatHome,
} from "./antigravityHomes";
import { antigravityInstructionsText } from "./antigravityInstructions";
import { addedUsage, currentModelOf, promptBlocks, updatedModelChoice } from "./antigravityPrompts";
import { AntigravityRecord } from "./antigravityRecord";
import { tierOf } from "./antigravitySignInCheck";
import { AGY_OLDEST_SERVED, AGY_SEAT_OLDEST, ANTIGRAVITY_WORDS } from "./antigravityWords";
import { CrewGate, writeCrewHooks } from "./crewHooks";
import { agyCut, agyFieldGuide, agyNotEnabled } from "./toolBudget";

export { ANTIGRAVITY_SEAT_AGENT } from "./antigravityHomes";
export { ANTIGRAVITY_WINDOWS_SHELL } from "./antigravityInstructions";
export { AGY_OLDEST_SERVED, AGY_SEAT_OLDEST, ANTIGRAVITY_WORDS } from "./antigravityWords";

/**
 * One Antigravity crewmate's conversation, run by the Antigravity program
 * the person installed, in its mode for other apps (`agy acp`, the Agent
 * Client Protocol over its stdin and stdout), on the person's own Google
 * sign-in, which only the program holds (INF-3776, the captain's approved
 * plan). Infinitary never reads that sign-in, never calls Google itself,
 * names itself as itself and runs every model the program offers that
 * sign-in but its Orchestrator pairings (#982).
 *
 * Crewmates run on `agy`'s default agent with its coding tools, `crewHooks`
 * asking before every call so the action gate answers each question, and the
 * app's tools served over a loopback MCP server named in `session/new`.
 *
 * The program runs as Google ships it: its default agent, with its own
 * tools and its own system prompt, never a custom agent of the app's and
 * never a word added to that prompt (docs/antigravity-client.md, "Google's
 * terms"). Antigravity serves crewmates only; the first mate, which needs
 * no tool but the app's, never runs on it, so a spec with no built-in tools
 * is refused.
 *
 * What it can honestly deliver (`ANTIGRAVITY_CONTROL_PROFILE`): a steer
 * waits for the next turn; a turn is stopped with `session/cancel`;
 * background work runs inside the program, out of the host's sight; and
 * a failure is prose. The program types no reached limit: it ends the turn
 * with a step of its own, its message as `PROGRAM_ERROR_STEP` words and
 * then `end_turn`, or answers the prompt with a -32603 error. Either form
 * asks the program's own usage report, and only a limit that report reads
 * as spent holds (`spentUntil`, INF-11837): the turn's model, with the
 * rest of its model group, when the report names the model's group, else
 * the account.
 */

/**
 * The longest tool answer the program hands its model whole, in bytes: longer
 * answers are paged by `pageToolAnswers` so the seat never loses the middle
 * to a file it has no tool to open.
 */
export const ANTIGRAVITY_TOOL_ANSWER_WHOLE = 9_000;

export const ANTIGRAVITY_CONTROL_PROFILE: ControlProfile = {
  steer: "native",
  interruptGranularity: "turn",
  quotaEvents: false,
  backgroundWork: "client",
  failureSignals: "text",
  toolAnswerWhole: ANTIGRAVITY_TOOL_ANSWER_WHOLE,
};

/** A crewmate's steer waits for the next turn (`followup-queue`). */
export const ANTIGRAVITY_CREW_PROFILE: ControlProfile = {
  steer: "followup-queue",
  interruptGranularity: "turn",
  quotaEvents: false,
  backgroundWork: "client",
  failureSignals: "text",
};

const OPEN_WAIT_MS = 120_000;

/** How a crewmate's program is named when the system holds or stops it (`asTaskProgram`). */
// i18n-exempt: a product name.
const ANTIGRAVITY_PROGRAM_LABEL = "Antigravity";

/** The provider an Antigravity-served model is named under. */
export const ANTIGRAVITY_MODEL_PROVIDER = "google-antigravity";

/**
 * The non-coding resource/task tools `agy`'s custom agent keeps beside the
 * app's own MCP server when `excludeDefaultComponents: true`. Any coding tool
 * (`run_command`, `read_file`, `edit_file`, etc.) is outside this set and stops
 * the seat immediately (`notIsolated`).
 */
const SEAT_PROGRAM_TOOLS: ReadonlySet<string> = new Set([
  "list_resources",
  "read_resource",
  "manage_task",
]);

/**
 * How the program words a failed turn's error step, as agy 1.5's ACP server
 * sends it (`sendStepUpdatesForGen`: a newline, a warning sign, a space and
 * the step's message, in one message chunk). Only a trigger to read the
 * usage report: the words never hold an account.
 */
const PROGRAM_ERROR_STEP = "\n\u26a0 ";

/** JSON-RPC's internal error, which the program answers a failed prompt with, carrying its message. */
const ACP_INTERNAL_ERROR = -32603;

/** The Agent Client Protocol version the client speaks. */
const ACP_PROTOCOL_VERSION = 1;
const CANCEL_GRACE_MS = 10_000;

const PROGRAM_TOOL_NAMES: ReadonlySet<string> = new Set([
  "bash",
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "fetch",
  "think",
]);

/** How a session finds and starts the program; a stand-in replaces it in tests. */
export type AgyLaunch = (env: NodeJS.ProcessEnv) => { command: string; args: string[] } | undefined;

export type AntigravitySessionDeps = {
  /** This app's version, which the client names itself with. */
  clientVersion: string;
  launch?: AgyLaunch;
  log?: (line: string) => void;
  cancelGraceMs?: number;
  /** How long an exchange that opens a conversation may wait (`OPEN_WAIT_MS`). */
  openWaitMs?: number;
  now?: () => number;
  /** Environment override for tests; `hostEnv()` by default. */
  env?: () => NodeJS.ProcessEnv;
  /** The home the person's own instructions and skills are read from; this user's by default. */
  home?: string;
  /**
   * The app-owned folder the first mate's seat runs the program in (its
   * `--gemini-dir`); without it the seat is refused.
   */
  seatHome?: string;
  /**
   * Returns the `.gemini` folder for a folder-isolated Antigravity account, or
   * undefined for an account on `agy`'s own sign-in.
   */
  accountFolder?: (accountId: string) => string | undefined;
  /** Gemini Enterprise / Google Cloud settings configured on the account, if any. */
  accountEnterprise?: (accountId: string) => AntigravityEnterpriseConfig | undefined;
  /** Whether the bound Antigravity account is Gemini Enterprise / GCP-backed and eligible to seat First Mate. */
  isEnterpriseAccount?: (accountId: string) => boolean;
  /** Optional Mise directory resolver override for tests. */
  mise?: MiseResolver;
  /** The models the program offered when a conversation opened, for the account's own list. */
  onOffered?: (accountId: string, models: readonly OfferedModel[]) => void;
  /**
   * The thinking menu a full option list named for one model, by that
   * model's id, for the account's Models board (`AntigravityOffers.noteLevels`).
   */
  onLevels?: (accountId: string, modelId: string, capabilities: ReasoningCapabilities) => void;
  /**
   * A turn started (true) or ended (false), once each, so the allowance is
   * read while work runs (`AntigravityAllowance.turnStarted`).
   */
  /** The plan tier `session/new` named, when it named one. */
  onTier?: (accountId: string, tier: string) => void;
  onTurn?: (running: boolean) => void;
  /** Opening the conversation met a typed cut-off, such as a signed-out program. */
  onCutOff?: (accountId: string, cutOff: CutOff) => void;
  /**
   * A turn on the account, on `model`, ended as the program ends a failed
   * one: read the account's usage report now and answer when what it holds
   * resets, with `limit` naming the model group whose spent limit holds the
   * model alone; undefined when the report shows room or cannot be read
   * (`AntigravityAllowance.spentUntil`). Absent, no turn is held on it.
   */
  spentUntil?: (
    accountId: string,
    model?: { id: string },
  ) => Promise<{ resetsAt: number; limit?: string } | undefined>;
  /** Platform override for tests; defaults to `hostPlatform()`. */
  platform?: NodeJS.Platform;
};

class AntigravityRefusal extends Error {
  constructor(
    message: string,
    readonly cutOff?: CutOff,
  ) {
    super(message);
    this.name = "AntigravityRefusal";
  }
}

type Live = {
  acp: AcpConnection;
  sessionId: string;
  reportsContext?: boolean;
};

type Sent = {
  steer?: { text: string; read: boolean };
  answered: boolean;
  taken?: boolean;
  answer?: unknown;
};

type Running = {
  kind: "running";
  resolve: () => void;
  text: string;
  images?: SessionImage[];
  order?: string;
  read: boolean;
  entry?: string;
  cancel?: { cut?: string };
  ended: Set<string>;
  started: Set<string>;
  live?: Live;
  sent: Sent[];
  queued: { text: string; images?: SessionImage[] }[];
  usage?: FmUsage;
  requests: number;
  afterTool: boolean;
  streamed: number;
  /** The program sent a failed step's message (`PROGRAM_ERROR_STEP`). */
  programError?: boolean;
};
type Turn = { kind: "idle" } | Running;

export const defaultAgyLaunch: AgyLaunch = (env) => {
  const command = resolveAgyExecutable(env);
  return command ? { command, args: ["acp"] } : undefined;
};

export class AntigravitySession implements ModelSession {
  get controlProfile(): ControlProfile {
    return this.seat ? ANTIGRAVITY_CONTROL_PROFILE : ANTIGRAVITY_CREW_PROFILE;
  }
  private id: string | undefined;
  private live: Live | undefined;
  private attaching: Promise<Live> | undefined;
  private turn: Turn = { kind: "idle" };
  private life: "open" | "disposed" = "open";
  private readonly listeners = new Set<(event: SessionEvent) => void>();
  private held: string[] = [];
  private readonly gate = new CrewGate(() => ({ ...this.spec, sessionId: this.live?.sessionId }));
  private record: AntigravityRecord | undefined;
  private model: OfferedModel | undefined;
  private said: string | undefined;
  private opened: Reasoning | undefined;
  private instructions: ServedInstructions | undefined;
  private instructionsHeld = false;
  private modelConfigId: string | undefined;
  private thinking: { choice: ThinkingChoice; value: string | undefined } | undefined;
  private wantedThinking: ThinkingLevel | undefined;
  private startup:
    | {
        acp: AcpConnection;
        models: Map<string, string | undefined>;
        levels: Map<string, ThinkingChoice | undefined>;
      }
    | undefined;
  private loading = false;
  private staging: StagingFolder | undefined;
  private runbookSkills: { name: string; dir: string }[] = [];
  private afterSettle: (() => void)[] = [];
  private readonly toolServer: AcpToolServer;
  private readonly own: ReadonlySet<string>;
  private readonly fieldGuide: string;
  private readonly retirement: { promise: Promise<void>; resolve: () => void };
  private readonly shells: ShellCalls;

  private constructor(
    private readonly spec: SessionSpec,
    private readonly recordDir: string,
    private resumeId: string | undefined,
    private readonly deps: AntigravitySessionDeps,
  ) {
    this.toolServer = new AcpToolServer(spec.tools);
    this.own = new Set(spec.tools.map((tool) => tool.name));
    this.shells = new ShellCalls({ workingCopy: spec.cwd });
    this.fieldGuide = agyFieldGuide(spec.tools);
    this.instructions = spec.instructions.served;
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    this.retirement = { promise, resolve };
  }

  /**
   * Opens a crewmate's or (for Gemini Enterprise accounts) the first mate's
   * conversation: the program started, the conversation new or reopened.
   */
  static async open(spec: SessionSpec, deps: AntigravitySessionDeps): Promise<AntigravitySession> {
    if (spec.shape.turns !== "rolling") {
      throw new Error(ANTIGRAVITY_WORDS.noOneShot);
    }
    if (spec.builtins === "none") {
      if (!deps.seatHome) throw new Error(ANTIGRAVITY_WORDS.noOneShot);
      const enterpriseEligible =
        spec.binding.backend === "antigravity" &&
        deps.isEnterpriseAccount?.(spec.binding.accountId) === true;
      if (!enterpriseEligible) {
        throw new Error(ANTIGRAVITY_WORDS.enterpriseOnly);
      }
    }
    const record = spec.shape.record;
    const resumeId = record.resume?.backend === "antigravity" ? record.resume.sessionId : undefined;
    const session = new AntigravitySession(spec, record.dir, resumeId, deps);
    // A list past the program's budget would lose its largest tools without
    // a word, so it never reaches the program (issue #324).
    const cut = agyCut(session.toolServer.served);
    if (cut.length > 0) {
      session.dispose();
      throw new Error(ANTIGRAVITY_WORDS.overBudget(cut));
    }
    try {
      await session.stageSkills();
      await session.attach();
    } catch (caught) {
      session.dispose();
      if (
        caught instanceof AntigravityRefusal &&
        caught.cutOff &&
        spec.binding.backend === "antigravity"
      ) {
        deps.onCutOff?.(spec.binding.accountId, caught.cutOff);
      }
      throw caught;
    }
    return session;
  }

  /** The first mate's seat: the app's tools alone, as the program's custom agent. */
  private get seat(): boolean {
    return this.spec.builtins === "none";
  }

  private get openWaitMs(): number {
    return this.deps.openWaitMs ?? OPEN_WAIT_MS;
  }

  get sessionId(): string {
    return this.id ?? "";
  }

  resume(): SessionResume | undefined {
    return this.id ? { backend: "antigravity", sessionId: this.id } : undefined;
  }

  recordPath(): string | undefined;
  recordPath(options: { refresh?: boolean }): string | undefined;
  recordPath(): string | undefined {
    return this.record?.path;
  }

  modelRef(): { provider: string; id: string } | undefined {
    return this.model ? { provider: ANTIGRAVITY_MODEL_PROVIDER, id: this.model.id } : undefined;
  }

  modelLabel(): string | undefined {
    return this.model?.name;
  }

  isStreaming(): boolean {
    return this.turn.kind !== "idle";
  }

  subscribe(listener: (event: SessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  shellCommands(listener: (body: ShellAuditBody) => void): () => void {
    return this.shells.listen(listener);
  }

  prompt(text: string, images?: SessionImage[], order?: string): Promise<void> {
    if (this.life !== "open") return Promise.reject(new Error(ANTIGRAVITY_WORDS.ended));
    if (this.isStreaming()) return Promise.reject(new Error(ANTIGRAVITY_WORDS.busy));
    return new Promise<void>((resolve) => {
      const turn: Running = {
        kind: "running",
        resolve,
        text,
        ...(images?.length ? { images } : {}),
        ...(order ? { order } : {}),
        read: false,
        ended: new Set(),
        started: new Set(),
        sent: [],
        queued: [],
        requests: 1,
        afterTool: false,
        streamed: 0,
      };
      this.turn = turn;
      this.deps.onTurn?.(
        true,
        this.spec.binding.backend === "antigravity" ? this.spec.binding.accountId : undefined,
      );
      void this.run(turn, text, images);
    });
  }

  /**
   * On the seat, into the running turn as another prompt (`native`). One
   * that arrives before the turn's own prompt went out follows it at once;
   * a crewmate's, one with no turn running, and one the turn did not end
   * well after are given back undelivered (`takeUndeliveredSteers`).
   */
  steer(text: string, images?: SessionImage[]): Promise<void> {
    if (this.life !== "open") return Promise.reject(new Error(ANTIGRAVITY_WORDS.ended));
    const turn = this.turn;
    if (!this.seat || turn.kind !== "running" || turn.cancel) {
      this.held.push(text);
    } else if (!turn.live) {
      turn.queued.push({ text, images });
    } else {
      this.sendSteer(turn, turn.live, text, images);
    }
    return Promise.resolve();
  }

  takeUndeliveredSteers(): string[] {
    const held = this.held;
    this.held = [];
    return held;
  }

  /**
   * The level the next turn runs at, when the spec asked for per-turn
   * thinking (the first mate's seat); a crewmate's is fixed when it opens.
   */
  setThinkingLevel(level: ThinkingLevel): void {
    if (this.spec.thinking.perTurn) this.wantedThinking = level;
  }

  reasoning(): Reasoning | undefined {
    return this.opened;
  }

  serveInstructions(instructions: ServedInstructions): void {
    if (instructions.sha === this.instructions?.sha) return;
    this.instructions = instructions;
    this.instructionsHeld = false;
  }

  takeRenewal(): undefined {
    return undefined;
  }

  servedState(): ServedState | undefined {
    return undefined;
  }

  async abort(failure?: string): Promise<void> {
    const turn = this.turn;
    if (turn.kind !== "running") return;
    turn.cancel = { cut: failure ?? turn.cancel?.cut };
    const live = this.live;
    if (!live) return;
    live.acp.notify("session/cancel", { sessionId: live.sessionId });
    const timer = setTimeout(() => {
      if (this.turn === turn && this.live === live) void live.acp.close(500);
    }, this.deps.cancelGraceMs ?? CANCEL_GRACE_MS);
    timer.unref?.();
  }

  async detach(): Promise<void> {
    if (this.isStreaming()) await new Promise<void>((done) => this.afterSettle.push(done));
    const live = this.live;
    this.live = undefined;
    await live?.acp.close();
  }

  dispose(): void {
    if (this.life === "disposed") return;
    this.life = "disposed";
    const turn = this.turn;
    if (turn.kind === "running") this.finish(turn, { error: ANTIGRAVITY_WORDS.ended });
    const live = this.live;
    this.live = undefined;
    this.staging?.release();
    this.shells.close();
    void (async () => {
      await this.attaching?.catch(() => undefined);
      await Promise.all([live?.acp.close(), this.live?.acp.close(), this.toolServer.stop()]);
      this.retirement.resolve();
    })();
  }

  closed(): Promise<void> {
    return this.retirement.promise;
  }

  // ---- the program ------------------------------------------------------------

  private attach(): Promise<Live> {
    if (this.live) return Promise.resolve(this.live);
    this.attaching ??= this.connect().finally(() => {
      this.attaching = undefined;
    });
    return this.attaching;
  }

  private async connect(): Promise<Live> {
    const baseEnv = withTaskShell(this.deps.env?.() ?? hostEnv(), this.spec.shell);
    const accountId =
      this.spec.binding.backend === "antigravity" ? this.spec.binding.accountId : undefined;
    const enterprise = accountId ? this.deps.accountEnterprise?.(accountId) : undefined;
    const resolved = await resolveAntigravityLaunchContextAsync(baseEnv, enterprise, {
      ...(this.deps.platform ? { platform: this.deps.platform } : {}),
      ...(this.deps.mise ? { mise: this.deps.mise } : {}),
    });
    const found = this.deps.launch
      ? this.deps.launch(resolved.env)
      : resolved.executable
        ? { command: resolved.executable, args: ["acp"] }
        : undefined;
    if (!found) throw new Error(ANTIGRAVITY_WORDS.missing);
    const accountGeminiDir =
      accountId && resolved.authMode !== "adc" && !resolved.hasExplicitProfileHome
        ? this.deps.accountFolder?.(accountId)
        : undefined;
    let launch = found;
    let launchEnv = resolved.env;
    let ownSignInLink: string | undefined;
    if (accountGeminiDir) {
      if (!hasAntigravityTokenFile(accountGeminiDir)) throw signedOut();
      if (this.seat) {
        const seatHome = await writeAntigravitySeatHome(
          this.deps.seatHome,
          this.toolServer,
          this.spec,
        );
        const built = buildAgyFolderLaunch({
          kind: "seat",
          baseArgs: found.args,
          geminiDir: accountGeminiDir,
          seatHome,
          seatAgent: ANTIGRAVITY_SEAT_AGENT,
          env: resolved.env,
          ...(this.deps.platform ? { platform: this.deps.platform } : {}),
        });
        if (built.link) applyAntigravityLink(built.link, this.deps.platform);
        launch = { command: found.command, args: built.args };
        launchEnv = built.env;
      } else {
        const crewHome = await this.crewHome();
        const built = buildAgyFolderLaunch({
          kind: "crewmate",
          baseArgs: found.args,
          geminiDir: accountGeminiDir,
          crewHome,
          env: resolved.env,
          ...(this.deps.platform ? { platform: this.deps.platform } : {}),
        });
        if (built.link) applyAntigravityLink(built.link, this.deps.platform);
        launch = { command: found.command, args: built.args };
        launchEnv = built.env;
      }
    } else if (this.seat) {
      const seatHome = await writeAntigravitySeatHome(
        this.deps.seatHome,
        this.toolServer,
        this.spec,
      );
      if (resolved.skipDefaultTokenLink) {
        cleanAntigravityOwnSignInSlot(seatHome);
      } else {
        linkAgyOwnSignIn(seatHome, resolved.tokenEnv, this.deps.platform);
        ownSignInLink = seatHome;
      }
      launch = {
        ...found,
        args: [...found.args, "--gemini-dir", seatHome, "--agent", ANTIGRAVITY_SEAT_AGENT],
      };
    } else {
      const crewHome = await this.crewHome();
      // On agy's own sign-in (or an Enterprise profileHome without a per-account
      // folder): a stale link from before goes first, then tokenEnv's file token
      // (if any) is linked in.
      if (resolved.skipDefaultTokenLink) {
        cleanAntigravityOwnSignInSlot(crewHome);
      } else {
        linkAgyOwnSignIn(crewHome, resolved.tokenEnv, this.deps.platform);
        ownSignInLink = crewHome;
      }
      launch = { ...found, args: [...found.args, "--gemini-dir", crewHome] };
    }
    if (ownSignInLink)
      programsOnLink.set(ownSignInLink, (programsOnLink.get(ownSignInLink) ?? 0) + 1);
    const processCwd = this.seat ? (resolved.processCwd ?? this.spec.cwd) : this.spec.cwd;
    let acp: AcpConnection;
    try {
      // A crewmate's program is a task's program for Linux's out-of-memory killer (../taskPrograms.ts).
      const program = asTaskProgram(
        launch.command,
        launch.args,
        this.deps.platform ?? hostPlatform(),
        // The first mate's own client stays in the app's group.
        this.spec.owner === FIRSTMATE_SESSION_ID
          ? undefined
          : { owner: this.spec.owner, label: ANTIGRAVITY_PROGRAM_LABEL },
      );
      acp = new AcpConnection(
        { command: program.file, args: program.args, cwd: this.spec.cwd, env: launchEnv },
        (method, params) => this.answerRequest(method, params),
      );
    } catch (caught) {
      if (ownSignInLink) releaseLink(ownSignInLink);
      throw caught;
    }
    // The program runs a crewmate's commands itself, so its heavy runs are the task's through it.
    const releaseRoot =
      acp.pid && this.spec.owner !== FIRSTMATE_SESSION_ID
        ? processRoots.add(acp.pid, this.spec.owner, "session")
        : undefined;
    acp.onNotification((method, params) => this.onNotification(acp, method, params));
    acp.onExit(() => {
      releaseRoot?.();
      this.onExit(acp);
      if (ownSignInLink) releaseLink(ownSignInLink);
    });
    this.startup = { acp, models: new Map(), levels: new Map() };
    try {
      return await this.handshake(acp);
    } catch (caught) {
      await acp.close(500);
      if (caught instanceof AcpError && caught.code === ACP_AUTH_REQUIRED) throw signedOut();
      throw caught;
    } finally {
      if (this.startup?.acp === acp) this.startup = undefined;
    }
  }

  private async handshake(acp: AcpConnection): Promise<Live> {
    let init: unknown;
    try {
      init = await acp.request(
        "initialize",
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: "infinitary", title: "Infinitary", version: this.deps.clientVersion },
        },
        this.openWaitMs,
      );
    } catch (caught) {
      if (!acp.alive && !(caught instanceof AcpTimeout)) throw new Error(ANTIGRAVITY_WORDS.old);
      throw caught;
    }
    const info = isRecord(init) ? init : {};
    const agentInfo = isRecord(info.agentInfo) ? info.agentInfo : {};
    const version = versionOf(agentInfo.version);
    if (version && !versionAtLeast(version, AGY_OLDEST_SERVED)) {
      throw new Error(ANTIGRAVITY_WORDS.old);
    }
    if (this.seat && !(version && versionAtLeast(version, AGY_SEAT_OLDEST))) {
      throw new Error(ANTIGRAVITY_WORDS.oldSeat);
    }
    const capabilities = isRecord(info.agentCapabilities) ? info.agentCapabilities : {};
    const mcp = isRecord(capabilities.mcpCapabilities) ? capabilities.mcpCapabilities : {};
    if (mcp.http === false) throw new Error(ANTIGRAVITY_WORDS.noTools);
    const advertised = mcp.http === true;
    const address = await this.toolServer.start();
    // On the seat, `writeAntigravitySeatHome` cleared the listing flag before
    // launch because the program may list `config/mcp_config.json` tools at boot.
    if (!this.seat) this.toolServer.takeListed();
    const mcpServers = this.seat ? [] : [{ type: "http", ...address }];
    const extraMeta = this.seat
      ? {}
      : { _meta: { antigravity: { eagerMcpServers: [address.name] } } };
    const cwd = this.spec.cwd;
    let opened: unknown;
    let sessionId: string | undefined;
    const reopen = this.resumeId ?? this.id;
    if (reopen) {
      const sessions = isRecord(capabilities.sessionCapabilities)
        ? capabilities.sessionCapabilities
        : {};
      const method =
        sessions.resume !== undefined && sessions.resume !== null
          ? "session/resume"
          : capabilities.loadSession === true
            ? "session/load"
            : undefined;
      if (method) {
        this.loading = method === "session/load";
        try {
          opened = await acp.request(
            method,
            { sessionId: reopen, cwd, mcpServers, ...extraMeta },
            this.openWaitMs,
            (result) => this.heardModel(acp, reopen, modelChoiceOf(result).current),
          );
          sessionId = reopen;
        } catch (caught) {
          if (caught instanceof AcpError && caught.code === ACP_AUTH_REQUIRED) throw signedOut();
          if (!acp.alive) throw caught;
          this.startup?.models.delete(reopen);
          // i18n-exempt: a log line for developers
          this.note(`the program could not reopen conversation ${reopen}; starting fresh`);
        } finally {
          this.loading = false;
        }
      } else {
        // i18n-exempt: a log line for developers
        this.note("the program reopens no conversation; starting fresh");
      }
      this.resumeId = undefined;
    }
    if (!sessionId) {
      opened = await acp.request(
        "session/new",
        { cwd, mcpServers, ...extraMeta },
        this.openWaitMs,
        (result) => {
          if (isRecord(result) && typeof result.sessionId === "string") {
            this.heardModel(acp, result.sessionId, modelChoiceOf(result).current);
          }
        },
      );
      sessionId = isRecord(opened) && typeof opened.sessionId === "string" ? opened.sessionId : "";
      if (!sessionId) throw new Error("Antigravity opened no conversation.");
      this.instructionsHeld = false;
    }
    if (isRecord(opened)) {
      const tier = tierOf(opened);
      if (tier && this.spec.binding.backend === "antigravity") {
        this.deps.onTier?.(this.spec.binding.accountId, tier);
      }
      if (this.seat && isConsumerAntigravityTier(tier)) {
        throw new Error(ANTIGRAVITY_WORDS.enterpriseOnly);
      }
    }
    if (this.seat) {
      if (this.toolServer.refused) throw new Error(ANTIGRAVITY_WORDS.notIsolated);
      if (!this.toolServer.takeListed()) throw new Error(ANTIGRAVITY_WORDS.noTools);
    } else if (!advertised && !this.toolServer.takeListed()) {
      throw new Error(ANTIGRAVITY_WORDS.noTools);
    }
    const live: Live = { acp, sessionId };
    await this.chooseModel(live, opened);
    if (this.seat && this.toolServer.refused) throw new Error(ANTIGRAVITY_WORDS.notIsolated);
    if (this.id !== sessionId || !this.record) {
      this.id = sessionId;
      this.record = new AntigravityRecord(
        AntigravityRecord.pathIn(this.recordDir, sessionId),
        sessionId,
        cwd,
        this.deps.now,
      );
    }
    if (this.spec.shape.turns === "rolling") this.record.stamp(this.spec.shape.record.stamp);
    this.live = live;
    return live;
  }

  /** The model and the thinking level the conversation runs at, set once per attachment. */
  private async chooseModel(live: Live, opened: unknown): Promise<void> {
    const choice: ModelChoice = modelChoiceOf(opened);
    if (choice.offered.length > 0 && this.spec.binding.backend === "antigravity") {
      this.deps.onOffered?.(this.spec.binding.accountId, choice.offered);
    }
    const wanted = this.spec.model?.id ?? this.model?.id;
    const chosen = chooseAntigravityModel(choice, wanted);
    if (typeof chosen === "string") throw new Error(chosen);
    this.modelConfigId = choice.configId;
    const models =
      this.startup?.acp === live.acp
        ? this.startup.models
        : new Map([[live.sessionId, choice.current]]);
    const levels =
      this.startup?.acp === live.acp
        ? this.startup.levels
        : new Map<string, ThinkingChoice | undefined>();
    levels.set(live.sessionId, thinkingChoiceOf(opened));
    // The opening answer's option list names the program's current model's levels.
    if (choice.current && isRecord(opened) && Array.isArray(opened.configOptions)) {
      this.heardLevels(choice.current, levels.get(live.sessionId));
    }
    const said = {
      get current() {
        return models.get(live.sessionId);
      },
      set current(id: string | undefined) {
        models.set(live.sessionId, id);
      },
    };
    if (chosen.id !== said.current) {
      said.current = undefined;
      levels.delete(live.sessionId);
      let heard = undefined as { model: string; choice: ThinkingChoice | undefined } | undefined;
      await this.setModel(live, chosen.id, (reply) => {
        said.current = this.modelConfigId
          ? (modelChoiceOf(reply).current ?? said.current)
          : chosen.id;
        if (isRecord(reply) && Array.isArray(reply.configOptions)) {
          const choice = thinkingChoiceOf(reply);
          levels.set(live.sessionId, choice);
          // A switch the program ignored or moved answers with another
          // model's list: its levels belong to the model it names, as the
          // sign-in check reads them.
          heard = { model: modelChoiceOf(reply).current ?? chosen.id, choice };
        }
      });
      if (heard) this.heardLevels(heard.model, heard.choice);
    }
    const choiceOfThinking = levels.get(live.sessionId);
    const thinking = openingThinking(
      choiceOfThinking,
      this.wantedThinking ?? this.spec.thinking.level,
      this.spec.thinking.quick === true,
    );
    if (thinking.value !== undefined && choiceOfThinking) {
      await live.acp.request(
        "session/set_config_option",
        { sessionId: live.sessionId, configId: choiceOfThinking.configId, value: thinking.value },
        this.openWaitMs,
        (reply) => {
          said.current = modelChoiceOf(reply).current ?? said.current;
        },
      );
    }
    // The model the program said last, by any reply or update during
    // startup, is the one the prompt runs on; anything else sends none.
    if (said.current !== chosen.id) {
      const other = said.current
        ? (choice.offered.find((model) => model.id === said.current) ?? {
            id: said.current,
            name: said.current,
          })
        : undefined;
      throw new Error(
        other && !isOfferedAntigravityModel(other)
          ? antigravityModelRefusal(other)
          : m.accountsAntigravityModelUnconfirmed(),
      );
    }
    this.opened = thinking.reasoning;
    this.thinking = choiceOfThinking
      ? { choice: choiceOfThinking, value: thinking.value }
      : undefined;
    this.serve(chosen);
  }

  /** Hands the levels a full option list named for one model to the account's Models board. */
  private heardLevels(modelId: string, choice: ThinkingChoice | undefined): void {
    if (this.spec.binding.backend !== "antigravity") return;
    this.deps.onLevels?.(this.spec.binding.accountId, modelId, thinkingCapabilitiesOf(choice));
  }

  /** Asks the program for a model, by its model selector when it offers one; `onAnswer` hears its reply. */
  private setModel(live: Live, id: string, onAnswer: (reply: unknown) => void): Promise<unknown> {
    if (this.modelConfigId) {
      return live.acp.request(
        "session/set_config_option",
        { sessionId: live.sessionId, configId: this.modelConfigId, value: id },
        this.openWaitMs,
        onAnswer,
      );
    }
    return live.acp.request(
      "session/set_model",
      { sessionId: live.sessionId, modelId: id },
      this.openWaitMs,
      onAnswer,
    );
  }

  private heardModel(acp: AcpConnection, sessionId: string, current: string | undefined): void {
    if (this.startup?.acp === acp && current !== undefined)
      this.startup.models.set(sessionId, current);
  }

  private serve(model: OfferedModel): void {
    this.model = model;
    if (this.turn.kind === "running") this.sayModel();
  }

  private sayModel(): void {
    const model = this.model;
    if (!model || model.id === this.said) return;
    this.said = model.id;
    this.emit({
      type: "model_served",
      model: { provider: ANTIGRAVITY_MODEL_PROVIDER, id: model.id },
    });
  }

  /**
   * A crewmate's own folder for the program (`--gemini-dir`) with the hooks
   * that make it ask before every tool call (`crewHooks`).
   */
  private async crewHome(): Promise<string> {
    const home = await antigravityCrewHome(this.recordDir);
    await writeCrewHooks(home, this.deps.platform ?? hostPlatform());
    return home;
  }

  /**
   * Whether a tool the program runs for the seat is one the seat was given:
   * the app's own MCP tool (`mcp_infinitary_<name>`, or `<server>/<name>`) or
   * one the isolated custom agent keeps. Any coding tool stops the seat.
   */
  private seatAllows(call: Record<string, unknown>): boolean {
    const raw = typeof call.name === "string" ? call.name : "";
    for (const prefix of [`mcp_${CLAUDE_SEAT_TOOL_SERVER}_`, `${CLAUDE_SEAT_TOOL_SERVER}/`]) {
      if (raw.startsWith(prefix)) return this.own.has(raw.slice(prefix.length));
    }
    return SEAT_PROGRAM_TOOLS.has(raw);
  }

  private async answerRequest(method: string, params: unknown): Promise<unknown> {
    if (method === "session/request_permission" && isRecord(params)) {
      const options = Array.isArray(params.options) ? params.options.filter(isRecord) : [];
      if (this.seat) {
        const starting = this.startup !== undefined;
        const call = isRecord(params.toolCall) ? params.toolCall : {};
        if (starting || !this.seatAllows(call)) {
          if (!starting) void this.abort(ANTIGRAVITY_WORDS.notIsolated);
          const no = options.find((option) => option.kind === "reject_once");
          return no && typeof no.optionId === "string"
            ? { outcome: { outcome: "selected", optionId: no.optionId } }
            : { outcome: { outcome: "cancelled" } };
        }
        const pick =
          options.find((option) => option.kind === "allow_once") ??
          options.find((option) => option.kind === "allow_always");
        return pick && typeof pick.optionId === "string"
          ? { outcome: { outcome: "selected", optionId: pick.optionId } }
          : { outcome: { outcome: "cancelled" } };
      }
      if (isRecord(params.toolCall)) this.noteShell(params.toolCall);
      return this.gate.answer(params.toolCall, options);
    }
    throw new AcpError(-32601, `Infinitary does not answer ${method}.`);
  }

  private noteShell(call: Record<string, unknown>): void {
    const callId = typeof call.toolCallId === "string" ? call.toolCallId : "";
    if (!callId || call.kind !== "execute") return;
    // The program starts its commands inside its own process group, beside the helpers it keeps.
    if (this.live?.acp.pid) processRoots.runsCommand(this.live.acp.pid);
    const args = toolArgsOf(call);
    const text = (...keys: string[]) =>
      keys.map((key) => args[key]).find((value): value is string => typeof value === "string");
    const command = text("CommandLine", "command");
    if (command === undefined) return;
    const cwd = text("Cwd", "cwd"); // i18n-exempt: the program's own input key, never shown
    const description = text("toolSummary", "description");
    this.shells.started(callId, {
      command,
      ...(cwd ? { cwd } : {}),
      ...(description ? { description } : {}),
    });
  }

  private onExit(acp: AcpConnection): void {
    if (this.live?.acp !== acp) return;
    this.live = undefined;
    const turn = this.turn;
    if (turn.kind === "running") {
      this.finish(turn, { error: acp.stoppedText(), cut: turn.cancel?.cut });
    }
  }

  private onNotification(acp: AcpConnection, method: string, params: unknown): void {
    if (method !== "session/update" || !isRecord(params)) return;
    if (this.startup?.acp === acp) {
      if (isRecord(params.update) && typeof params.sessionId === "string") {
        const update = params.update;
        this.heardModel(acp, params.sessionId, currentModelOf(update));
        if (
          update.sessionUpdate === "config_option_update" &&
          Array.isArray(update.configOptions)
        ) {
          const list = { configOptions: update.configOptions };
          const choice = thinkingChoiceOf(list);
          this.startup.levels.set(params.sessionId, choice);
          // A switch whose full option list arrives as an update instead of
          // its answer: the levels belong to the model that list names.
          const named = modelChoiceOf(list).current;
          if (named) this.heardLevels(named, choice);
        }
      }
      return;
    }
    if (this.loading) return;
    if (this.live?.acp !== acp || params.sessionId !== this.live.sessionId) return;
    const turn = this.turn;
    const update = isRecord(params.update) ? params.update : undefined;
    if (!update) return;
    if (
      update.sessionUpdate === "config_option_update" ||
      update.sessionUpdate === "current_model_update"
    ) {
      this.noteModel(update);
      return;
    }
    if (update.sessionUpdate === "usage_update") this.live.reportsContext = true;
    if (turn.kind !== "running" || !this.record) return;
    const taskId = this.spec.owner;
    if (
      update.sessionUpdate === "agent_message_chunk" ||
      update.sessionUpdate === "agent_thought_chunk" ||
      update.sessionUpdate === "usage_update" ||
      (update.sessionUpdate === "tool_call" && !this.live.reportsContext)
    ) {
      if (!this.countRequest(turn)) return;
    }
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const text = contentText(update.content);
        if (!text) return;
        if (text.startsWith(PROGRAM_ERROR_STEP)) turn.programError = true;
        this.read(turn);
        this.readTakenSteers(turn);
        this.record.text(text);
        this.emit({ type: "assistant_delta", taskId, text });
        this.countOutput(turn, text);
        return;
      }
      case "agent_thought_chunk": {
        const text = contentText(update.content);
        if (!text) return;
        this.read(turn);
        this.readTakenSteers(turn);
        this.record.thinking(text);
        this.emit({ type: "thinking_delta", taskId, text });
        this.countOutput(turn, text);
        return;
      }
      case "tool_call":
      case "tool_call_update": {
        const callId = typeof update.toolCallId === "string" ? update.toolCallId : "";
        if (!callId) return;
        if (!turn.started.has(callId)) {
          if (update.sessionUpdate !== "tool_call") return;
          if (this.seat && !this.seatAllows(update)) {
            void this.abort(ANTIGRAVITY_WORDS.notIsolated);
            return;
          }
          this.read(turn);
          this.readTakenSteers(turn);
          turn.started.add(callId);
          if (!this.seat) this.gate.began(callId, update);
          const toolName = toolNameOf(update, this.own);
          this.record.toolCall(callId, toolName, toolArgsOf(update));
          if (!this.seat) this.noteShell(update);
          this.emit({ type: "tool_start", taskId, callId, toolName });
        }
        if (
          (update.status === "completed" || update.status === "failed") &&
          !turn.ended.has(callId)
        ) {
          turn.ended.add(callId);
          const isError = update.status === "failed";
          const toolName = this.record.toolNameOf(callId);
          const result = toolResultText(update);
          this.record.toolResult(callId, result, isError);
          if (!this.seat) this.shells.ended(callId, isError);
          this.emit({ type: "tool_end", taskId, callId, toolName, isError });
          const cut =
            toolName && PROGRAM_TOOL_NAMES.has(toolName)
              ? undefined
              : agyNotEnabled(result, this.own, CLAUDE_SEAT_TOOL_SERVER);
          if (cut) {
            void this.abort(ANTIGRAVITY_WORDS.toolCut(cut));
            return;
          }
          this.emit({ type: "request_started" });
          turn.afterTool = true;
          if (!this.seat) {
            this.gate.ended(callId, result, () => this.turn === turn && this.abort());
          }
        }
        return;
      }
      default:
        return;
    }
  }

  private countRequest(turn: Running): boolean {
    if (turn.cancel) return false;
    if (!turn.afterTool) return true;
    turn.afterTool = false;
    turn.requests += 1;
    turn.streamed = 0;
    const cap = this.spec.bounds?.request?.maxModelTurns;
    if (cap !== undefined && cap > 0 && turn.requests > cap) {
      void this.abort(modelTurnsErrorMessage(cap));
      return false;
    }
    return true;
  }

  private countOutput(turn: Running, text: string): void {
    turn.streamed += text.length;
    const cap = this.spec.bounds?.request?.maxOutputTokens;
    if (cap !== undefined && cap > 0 && turn.streamed > cap * CHARS_PER_OUTPUT_TOKEN) {
      void this.abort(outputCapErrorMessage(cap));
    }
  }

  /** The program said which model answers now; an Orchestrator is never asked for. */
  private noteModel(update: Record<string, unknown>): void {
    const choice = updatedModelChoice(update);
    if (!choice?.current) return;
    const known = choice.offered.find((model) => model.id === choice.current) ?? {
      id: choice.current,
      name: this.model?.id === choice.current ? this.model.name : choice.current,
    };
    if (isOfferedAntigravityModel(known)) {
      this.serve(known);
      return;
    }
    // No work goes on an Orchestrator (INF-9508). A running turn ends at
    // once and the program is stopped, so the next prompt reattaches and
    // chooses a model it runs again or refuses (`chooseModel`).
    // i18n-exempt: a log line for developers
    this.note(`the program moved the conversation to ${known.id}; stopping it`);
    const live = this.live;
    if (!live) return;
    const turn = this.turn;
    if (turn.kind === "running") {
      this.finish(turn, { error: antigravityModelRefusal(known) });
    }
    this.live = undefined;
    void live.acp.close(500);
  }

  // ---- a turn -----------------------------------------------------------------

  private async run(turn: Running, text: string, images?: SessionImage[]): Promise<void> {
    let live: Live;
    try {
      live = await this.attach();
      if (this.turn === turn && !turn.cancel) await this.turnThinking(live);
    } catch (caught) {
      this.fail(turn, caught);
      return;
    }
    if (!this.stillRuns(turn)) return;
    if (this.seat && this.toolServer.refused) {
      this.live = undefined;
      void live.acp.close(500);
      this.fail(turn, new Error(ANTIGRAVITY_WORDS.notIsolated));
      return;
    }
    const blocks: Record<string, unknown>[] = [];
    const lead = this.instructionsHeld ? undefined : await this.instructionsText();
    // The files are read off the main thread, so a stop can land meanwhile.
    if (!this.stillRuns(turn)) return;
    if (lead) blocks.push({ type: "text", text: lead });
    if (!this.seat) blocks.push(...this.gate.words());
    blocks.push(...promptBlocks(text, images));
    this.emit({ type: "request_started" });
    this.sayModel();
    turn.live = live;
    if (this.seat) this.toolServer.hold(false);
    const own = this.send(turn, live, blocks, { answered: false });
    const queued = turn.queued;
    turn.queued = [];
    for (const steer of queued) this.sendSteer(turn, live, steer.text, steer.images);
    if (await own) {
      if (lead) this.instructionsHeld = true;
    }
  }

  private sendSteer(turn: Running, live: Live, text: string, images?: SessionImage[]): void {
    this.record?.user(text, images);
    void this.send(turn, live, promptBlocks(text, images), {
      steer: { text, read: false },
      answered: false,
    });
  }

  /** Whether the turn still goes on; one cancelled while it waited is finished here. */
  private stillRuns(turn: Running): boolean {
    if (this.turn !== turn) return false;
    if (!turn.cancel) return true;
    this.finish(turn, { cancelled: true, cut: turn.cancel.cut });
    return false;
  }

  /** Sends the turn's prompt and reads its answer: answers whether the program took it. */
  private async send(
    turn: Running,
    live: Live,
    blocks: Record<string, unknown>[],
    sent: Sent,
  ): Promise<boolean> {
    turn.sent.push(sent);
    let answer: unknown;
    try {
      answer = await live.acp.request("session/prompt", {
        sessionId: live.sessionId,
        prompt: blocks,
      });
    } catch (caught) {
      sent.answered = true;
      if (this.turn !== turn) return false;
      if (turn.sent.some((other) => !other.answered)) return false;
      if (!live.acp.alive) {
        this.finish(turn, { error: live.acp.stoppedText(), cut: cutOf(turn) });
        return false;
      }
      if (caught instanceof AcpError && caught.code === ACP_INTERNAL_ERROR) {
        const cutOff = await this.spentUntil(turn);
        if (cutOff) {
          this.finish(turn, { error: ANTIGRAVITY_WORDS.spent, cutOff });
          return false;
        }
      }
      this.fail(turn, caught);
      return false;
    }
    sent.answered = true;
    sent.taken = true;
    sent.answer = answer;
    if (this.turn !== turn) return true;
    turn.usage = usageOf(answer);
    const stop = isRecord(answer) ? answer.stopReason : undefined;
    if (stop === "end_turn" && turn.programError) {
      const cutOff = await this.spentUntil(turn);
      if (cutOff) {
        this.read(turn);
        this.finish(turn, { usage: turn.usage, error: ANTIGRAVITY_WORDS.spent, cutOff });
        return true;
      }
    }
    this.settle(turn, answer);
    return true;
  }

  /**
   * What a turn that ended as the program ends a failed one holds, by a
   * usage report read now: the turn's model until its group's spent limit
   * resets, when the report names that group, else the account; undefined
   * when the report shows room or cannot be read, or the turn was cancelled
   * meanwhile.
   */
  private async spentUntil(turn: Running): Promise<CutOff | undefined> {
    const binding = this.spec.binding;
    if (binding.backend !== "antigravity" || !this.deps.spentUntil) return undefined;
    const model = this.model;
    const held = await this.deps
      .spentUntil(binding.accountId, model ? { id: model.id } : undefined)
      .catch(() => undefined);
    if (!held || this.turn !== turn || turn.cancel) return undefined;
    return held.limit && model
      ? { class: "no_headroom", resetsAt: held.resetsAt, model: model.id, limit: held.limit }
      : { class: "no_headroom", resetsAt: held.resetsAt };
  }

  /** Ends a turn on the answer that carries its end. */
  private settle(turn: Running, answer: unknown): void {
    const stop = isRecord(answer) ? answer.stopReason : undefined;
    const usage = turn.usage;
    switch (stop) {
      case "end_turn":
        this.read(turn);
        // On the seat every answered model request reports usage; a turn
        // the program ended with none ended on a failure it told in words.
        if (this.seat && !usageOf(answer)) {
          this.finish(turn, {
            error:
              this.record?.openText().trim() ||
              m.accountsAntigravityTurnLimit({ reason: m.accountsAntigravityTurnLimitUnknown() }),
          });
          return;
        }
        if (cutOf(turn) === undefined) {
          for (const each of turn.sent) if (each.steer && each.taken) this.readSteer(each.steer);
        }
        this.finish(turn, { usage });
        return;
      case "cancelled":
        this.finish(turn, { usage, cancelled: true, cut: cutOf(turn) });
        return;
      case "refusal":
        // The protocol's refusal, read as a spent plan since INF-3776, though
        // agy 1.5 never sends it (INF-11837); a limit it reaches comes as
        // prose, read in `send`.
        this.finish(turn, {
          usage,
          error: ANTIGRAVITY_WORDS.spent,
          cutOff: { class: "no_headroom" },
        });
        return;
      default:
        if (typeof stop === "string") this.read(turn);
        this.finish(turn, {
          usage,
          error: m.accountsAntigravityTurnLimit({
            reason: String(stop ?? m.accountsAntigravityTurnLimitUnknown()),
          }),
          length: true,
        });
        return;
    }
  }

  private fail(turn: Running, caught: unknown): void {
    if (caught instanceof AcpError && caught.code === ACP_AUTH_REQUIRED) caught = signedOut();
    const message = caught instanceof Error ? caught.message : String(caught);
    this.finish(turn, {
      error: message,
      ...(caught instanceof AntigravityRefusal && caught.cutOff ? { cutOff: caught.cutOff } : {}),
    });
  }

  private finish(
    turn: Running,
    ending: {
      usage?: ReturnType<typeof usageOf>;
      error?: string;
      cutOff?: CutOff;
      cancelled?: boolean;
      cut?: string;
      length?: boolean;
    },
  ): void {
    if (this.turn !== turn) return;
    if (this.seat) this.toolServer.hold(true);
    const cut = cutOf(turn);
    const end = cut !== undefined ? { usage: ending.usage, cancelled: true, cut } : ending;
    this.turn = { kind: "idle" };
    this.deps.onTurn?.(
      false,
      this.spec.binding.backend === "antigravity" ? this.spec.binding.accountId : undefined,
    );
    for (const sent of turn.sent)
      if (sent.steer && !sent.steer.read) this.held.push(sent.steer.text);
    for (const steer of turn.queued) this.held.push(steer.text);
    turn.queued = [];
    const taskId = this.spec.owner;
    const text = this.record?.openText().trim() || undefined;
    const failure = end.cancelled ? end.cut : (end.error ?? end.cut);
    this.record?.end(
      end.cancelled ? "aborted" : end.length ? "length" : failure ? "error" : "stop",
      this.modelRef(),
      failure,
    );
    if (failure !== undefined) {
      this.emit({
        type: "turn_failed",
        taskId,
        error: failure,
        ...(end.cutOff ? { cutOff: end.cutOff } : {}),
      });
    }
    this.emit({ type: "turn_end", taskId, ...(end.usage ? { usage: end.usage } : {}) });
    this.emit({ type: "turn_closed", ...(failure === undefined && text ? { text } : {}) });
    turn.resolve();
    const waiting = this.afterSettle;
    this.afterSettle = [];
    for (const done of waiting) done();
  }

  private read(turn: Running): void {
    if (turn.read) return;
    turn.read = true;
    turn.entry = this.record?.user(turn.text, turn.images);
    this.emitRead(turn.text, {
      ...(turn.entry && this.id ? { entry: `id:${this.id}/${turn.entry}` } : {}),
      ...(turn.order ? { order: turn.order } : {}),
    });
  }

  private readTakenSteers(turn: Running): void {
    // Once an earlier prompt was answered to fold in a steer, the model's next
    // activity proves that steer was read.
    for (let i = 1; i < turn.sent.length; i += 1) {
      const prev = turn.sent[i - 1];
      const curr = turn.sent[i];
      if (prev?.taken && curr?.steer && !curr.steer.read) {
        this.readSteer(curr.steer);
      }
    }
  }

  private readSteer(steer: { text: string; read: boolean }): void {
    if (steer.read) return;
    steer.read = true;
    this.emitRead(steer.text);
  }

  private emitRead(text: string, at: { entry?: string; order?: string } = {}): void {
    this.emit({
      type: "input_read",
      textSha256: createHash("sha256").update(text).digest("hex"),
      ...at,
    });
  }

  // ---- instructions -----------------------------------------------------------

  /**
   * The app's instructions as the head of a prompt: the role's base, the
   * served text, the working copy's own instruction file, read now, the
   * person's own instructions under the personal opt-in, and the skills -
   * the working copy's, the person's under the opt-in, then the runbook
   * skills none of them names (FI3-789, as Pi and Claude serve them).
   */
  private instructionsText(): Promise<string | undefined> {
    return antigravityInstructionsText({
      seat: this.seat,
      spec: this.spec,
      instructions: this.instructions,
      fieldGuide: this.fieldGuide,
      platform: this.deps.platform,
      home: this.deps.home,
      runbookSkills: this.runbookSkills,
    });
  }

  private async stageSkills(): Promise<void> {
    if (this.seat) return;
    const skills = this.spec.runbookSkills;
    if (!skills || skills.length === 0) return;
    this.staging = await claimStagingFolder(this.recordDir);
    this.runbookSkills = await stageRunbookSkills(skills, join(this.staging.dir, "runbook-skills"));
  }

  private note(line: string): void {
    this.deps.log?.(`[${this.spec.owner}] ${line}`);
  }

  private emit(event: SessionEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

function cutOf(turn: Running): string | undefined {
  return (turn as { cancel?: { cut?: string } }).cancel?.cut;
}

const programsOnLink = new Map<string, number>();

function releaseLink(folder: string): void {
  const left = (programsOnLink.get(folder) ?? 1) - 1;
  if (left > 0) {
    programsOnLink.set(folder, left);
    return;
  }
  programsOnLink.delete(folder);
  dropAgyOwnSignInLink(folder);
}

function signedOut(): AntigravityRefusal {
  return new AntigravityRefusal(ANTIGRAVITY_WORDS.signedOut, { class: "signed_out" });
}
