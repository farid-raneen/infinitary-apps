import { mkdirSync, rmSync } from "node:fs";
import type { ReasoningCapabilities } from "@shared/modelSlots";
import { ACP_AUTH_REQUIRED, AcpConnection, AcpError, isRecord } from "./acpConnection";
import {
  isOfferedAntigravityModel,
  modelChoiceOf,
  type OfferedModel,
  thinkingCapabilitiesOf,
  thinkingChoiceOf,
} from "./acpReading";
import {
  buildAgyFolderLaunch,
  cleanAntigravityOwnSignInSlot,
  dropAgyOwnSignInLink,
  hasAntigravityTokenFile,
  linkAgyOwnSignIn,
} from "./antigravityFolder";

/**
 * Whether the installed Antigravity is already signed in, asked of the
 * program itself over its own protocol (INF-8539's approved plan,
 * docs/antigravity-client.md "Signing in"): `initialize`, then
 * `session/new` with no tool servers, then `session/close`, and the program
 * is stopped. Before the close it switches the session through each offered
 * model to read the thinking levels the program names for it. No prompt is
 * sent, so nothing of the plan is spent, and the
 * program runs in a folder the app owns (`--gemini-dir`), never the
 * person's own Antigravity folder, so their rules, hooks and servers stay
 * out.
 *
 * Only an opened session counts as signed in. The program answers a
 * missing, expired or revoked sign-in with the protocol's `auth_required`
 * (-32000); that, the time limit, an exit or any other answer is not signed
 * in, and the caller runs the program's own sign-in instead.
 */

/** How long the whole check may take, the program's start included. */
export const SIGN_IN_CHECK_MS = 20_000;

export type SignInCheck =
  | {
      signedIn: true;
      /** The plan tier the program named (`_meta.antigravity.tier.name`), when it named one. */
      tier?: string;
      /** The models the opened session offered. */
      offered: OfferedModel[];
      /** Each offered model's thinking menu the program named, by model id. */
      levels: Map<string, ReasoningCapabilities>;
    }
  | { signedIn: false; why: "signed-out" | "timed-out" | "stopped" | "other" };

export type SignInCheckOptions = {
  /** The program and its leading arguments; the check adds `acp --gemini-dir <folder>`. */
  program: { command: string; args: readonly string[] };
  env: NodeJS.ProcessEnv;
  /** The app-owned folder the program reads as its home; removed after the check unless `keepFolder`. */
  folder: string;
  /** Optional process working directory for directory-scoped Mise/wrapper resolution; `session/new` still uses `folder`. */
  cwd?: string;
  /** Optional isolated profile environment holding the token file to link when `agyOwnSignIn` is true. */
  tokenEnv?: NodeJS.ProcessEnv;
  /** When true, skips linking `$HOME/.gemini/...` into `folder` so an external profile wrapper is not clobbered by a personal token. */
  skipOwnSignInLink?: boolean;
  /** When true, runs against an account's own folder with file-token storage forced and checks the token file first. */
  ownFolder?: boolean;
  /**
   * When true, runs on agy's own sign-in while Antigravity keeps one
   * account: the folder's token path links to agy's own token file when agy
   * keeps one (`linkAgyOwnSignIn`), and no file-token switch is passed.
   */
  agyOwnSignIn?: boolean;
  /** Which folder launcher kind is running (`sign-in-check` by default). */
  launcherKind?: "sign-in-check" | "offer-check";
  /** When true, keeps `folder` in place after the check instead of removing it. */
  keepFolder?: boolean;
  clientVersion: string;
  waitMs?: number;
  signal?: AbortSignal;
};

/** The protocol version the app speaks, as `antigravitySession.ts` does. */
const ACP_PROTOCOL_VERSION = 1;

export async function checkSignIn(options: SignInCheckOptions): Promise<SignInCheck> {
  const { folder } = options;
  if (options.ownFolder && !hasAntigravityTokenFile(folder)) {
    return { signedIn: false, why: "signed-out" };
  }
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (options.agyOwnSignIn && !options.ownFolder) {
      if (options.skipOwnSignInLink) cleanAntigravityOwnSignInSlot(folder);
      else linkAgyOwnSignIn(folder, options.tokenEnv ?? options.env);
    }
  } catch {
    return { signedIn: false, why: "other" };
  }
  const launch = options.ownFolder
    ? buildAgyFolderLaunch({
        kind: options.launcherKind ?? "sign-in-check",
        baseArgs: options.program.args,
        geminiDir: folder,
        env: options.env,
      })
    : {
        args: [...options.program.args, "acp", "--gemini-dir", folder],
        env: options.env,
      };
  const acp = new AcpConnection(
    {
      command: options.program.command,
      args: launch.args,
      cwd: options.cwd ?? folder,
      env: launch.env,
    },
    // The check answers no question the program asks: it runs nothing.
    async () => {
      throw new AcpError(-32601, "Infinitary only checks the sign-in here.");
    },
  );
  let timedOut = false;
  const stop = () => void acp.close(500);
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, options.waitMs ?? SIGN_IN_CHECK_MS);
  timer.unref?.();
  options.signal?.addEventListener("abort", stop, { once: true });
  try {
    await acp.request("initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "infinitary", title: "Infinitary", version: options.clientVersion },
    });
    const opened = await acp.request("session/new", { cwd: folder, mcpServers: [] });
    if (!isRecord(opened) || typeof opened.sessionId !== "string" || !opened.sessionId) {
      return { signedIn: false, why: "other" };
    }
    const choice = modelChoiceOf(opened);
    const levels = await readLevels(acp, opened.sessionId, opened);
    // The session opened: that is the answer. Closing it is good manners,
    // and a program that refuses or never answers the close changes nothing.
    await acp.request("session/close", { sessionId: opened.sessionId }, 2_000).catch(() => {});
    const tier = tierOf(opened);
    return { signedIn: true, ...(tier ? { tier } : {}), offered: choice.offered, levels };
  } catch (caught) {
    if (timedOut) return { signedIn: false, why: "timed-out" };
    if (caught instanceof AcpError && caught.code === ACP_AUTH_REQUIRED) {
      return { signedIn: false, why: "signed-out" };
    }
    return { signedIn: false, why: acp.alive ? "other" : "stopped" };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", stop);
    await acp.close(500);
    if (options.agyOwnSignIn && !options.ownFolder) dropAgyOwnSignInLink(folder);
    if (!options.keepFolder) {
      // Only the program's answer decides. A folder something still holds,
      // such as a helper the stopped program started or, on Windows, a
      // process working in it, stays for the next check to reuse.
      try {
        rmSync(folder, { recursive: true, force: true });
      } catch {}
    }
  }
}

/** How long one model switch may take while the check reads levels. */
const SWITCH_WAIT_MS = 5_000;

/**
 * Each offered model's thinking menu: `session/new` names the current
 * model's, and each other model's comes from the full option list the
 * program sends when the session switches to it, attributed to the model
 * that list names as current. A switch that fails or runs out of time ends
 * the reading with what it has: the session already opened, which is the
 * check's answer.
 */
async function readLevels(
  acp: AcpConnection,
  sessionId: string,
  opened: Record<string, unknown>,
): Promise<Map<string, ReasoningCapabilities>> {
  const levels = new Map<string, ReasoningCapabilities>();
  const heard = (answer: unknown, asked?: string) => {
    if (!isRecord(answer) || !Array.isArray(answer.configOptions)) return;
    const model = modelChoiceOf(answer).current ?? asked;
    if (model) levels.set(model, thinkingCapabilitiesOf(thinkingChoiceOf(answer)));
  };
  heard(opened);
  const choice = modelChoiceOf(opened);
  // Without a model selector the program sends no option list on a switch.
  if (!choice.configId) return levels;
  const stopListening = acp.onNotification((method, params) => {
    if (method !== "session/update" || !isRecord(params) || params.sessionId !== sessionId) return;
    const update = isRecord(params.update) ? params.update : undefined;
    if (update?.sessionUpdate === "config_option_update") heard(update);
  });
  try {
    for (const model of choice.offered.filter(isOfferedAntigravityModel)) {
      if (levels.has(model.id)) continue;
      const reply = await acp.request(
        "session/set_config_option",
        { sessionId, configId: choice.configId, value: model.id },
        SWITCH_WAIT_MS,
      );
      heard(reply, model.id);
    }
  } catch {
    // The levels read so far stand; the rest keep the shipped menu.
  } finally {
    stopListening();
  }
  return levels;
}

/** The plan tier a `session/new` answer names, as the program 1.5.20 names it. */
export function tierOf(opened: Record<string, unknown>): string | undefined {
  const meta = isRecord(opened._meta) ? opened._meta : undefined;
  const antigravity = isRecord(meta?.antigravity) ? meta.antigravity : undefined;
  const tier = isRecord(antigravity?.tier) ? antigravity.tier : undefined;
  const name = typeof tier?.name === "string" ? tier.name.trim() : "";
  return name || undefined;
}
