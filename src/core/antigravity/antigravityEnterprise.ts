import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, posix, win32 } from "node:path";
import {
  type AntigravityAuthMode,
  type AntigravityEnterpriseConfig,
  hasAntigravityEnterpriseConfig,
  isAntigravityAdcConfig,
  normalizeAntigravityEnterprise,
} from "@shared/antigravity";
import { settingFrom } from "@shared/envSettings";
import { hostPlatform } from "../platform";
import { resolveAgyExecutable } from "./agyExecutable";
import { ANTIGRAVITY_FILE_TOKEN_ENV, ANTIGRAVITY_FILE_TOKEN_VALUE } from "./antigravityFolder";

/**
 * Resolves the executable, environment, working directory and isolated token
 * home for an Antigravity Gemini Enterprise / Google Cloud setup, including
 * directory-scoped Mise configurations (`.mise.toml`) and profile-switched
 * `agy` wrappers (`AGY_PROFILE` / `profileHome`).
 */

const MISE_TIMEOUT_MS = 3_000;
const MISE_CACHE_TTL_MS = 30_000;

export type MiseResolution = {
  env: Record<string, string>;
  agyPath?: string;
};

export type MiseResolver = (
  workDir: string,
  env: NodeJS.ProcessEnv,
) => MiseResolution | undefined | Promise<MiseResolution | undefined>;

type CacheEntry = { at: number; value: MiseResolution | undefined };
const miseCache = new Map<string, CacheEntry>();

/** Clears the cached Mise directory lookups (used in tests or when settings change). */
export function clearAntigravityMiseCache(): void {
  miseCache.clear();
}

/**
 * Optional environment defaults (`INFINITARY_ANTIGRAVITY_*`) when an operator
 * launches Infinitary with a preconfigured Gemini Enterprise / Mise setup.
 * Never reads bare ambient `GOOGLE_CLOUD_PROJECT`, so consumer sign-ins and
 * unit tests stay unaffected by shell variables they did not configure for Infinitary.
 */
export function readEnvAntigravityEnterprise(
  env: NodeJS.ProcessEnv,
): AntigravityEnterpriseConfig | undefined {
  const rawAuthMode = settingFrom(env, "ANTIGRAVITY_AUTH_MODE");
  const authMode: AntigravityAuthMode | undefined =
    rawAuthMode === "adc" || rawAuthMode === "oauth" ? rawAuthMode : undefined;
  return normalizeAntigravityEnterprise({
    ...(authMode ? { authMode } : {}),
    project: settingFrom(env, "ANTIGRAVITY_PROJECT"),
    location: settingFrom(env, "ANTIGRAVITY_LOCATION"),
    credentialsPath: settingFrom(env, "ANTIGRAVITY_CREDENTIALS"),
    profileHome: settingFrom(env, "ANTIGRAVITY_PROFILE_HOME"),
    profile: settingFrom(env, "ANTIGRAVITY_PROFILE"),
    workDir: settingFrom(env, "ANTIGRAVITY_WORK_DIR") ?? settingFrom(env, "ANTIGRAVITY_WORKDIR"),
    command: settingFrom(env, "ANTIGRAVITY_COMMAND"),
  });
}

/** Expands a leading `~` or `~/` against the user's home folder. */
export function expandUserPath(
  raw: string | undefined,
  userHome: string,
  platform: NodeJS.Platform = hostPlatform(),
): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const pathMod = platform === "win32" ? win32 : posix;
  if (trimmed === "~") return userHome;
  if (trimmed.startsWith("~/") || (platform === "win32" && trimmed.startsWith("~\\"))) {
    return pathMod.join(userHome, trimmed.slice(2));
  }
  return trimmed;
}

function isDirectory(path: string | undefined): path is string {
  if (!path) return false;
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function resolveMiseBinary(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const isWindows = platform === "win32";
  const pathMod = isWindows ? win32 : posix;
  const bin = isWindows ? "mise.exe" : "mise";
  const home = (isWindows ? env.USERPROFILE : env.HOME) ?? homedir();
  const extra = isWindows
    ? []
    : [
        posix.join(home, ".local", "bin"),
        posix.join(home, ".local", "share", "mise", "bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
      ];
  const dirs = [...(env.PATH ?? "").split(pathMod.delimiter).filter(Boolean), ...extra];
  for (const dir of dirs) {
    const candidate = pathMod.join(dir, bin);
    if (!candidate.includes(".asar") && isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

function miseCacheKey(platform: NodeJS.Platform, workDir: string, env: NodeJS.ProcessEnv): string {
  return `${platform}:${workDir}:${env.PATH ?? ""}`;
}

function readCachedMise(
  platform: NodeJS.Platform,
  workDir: string,
  env: NodeJS.ProcessEnv,
): { hit: true; value: MiseResolution | undefined } | { hit: false } {
  const cached = miseCache.get(miseCacheKey(platform, workDir, env));
  if (cached && Date.now() - cached.at < MISE_CACHE_TTL_MS) {
    return { hit: true, value: cached.value };
  }
  return { hit: false };
}

function execFileOutput(
  file: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      file,
      [...args],
      {
        cwd,
        env,
        encoding: "utf8",
        timeout: MISE_TIMEOUT_MS,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) {
          resolve(undefined);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

/** Runs `mise env --json` and `mise which agy` asynchronously in `workDir`, bounded and cached. */
export async function defaultMiseResolverAsync(
  workDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = hostPlatform(),
): Promise<MiseResolution | undefined> {
  const cached = readCachedMise(platform, workDir, env);
  if (cached.hit) return cached.value;

  const key = miseCacheKey(platform, workDir, env);
  const mise = resolveMiseBinary(env, platform);
  if (!mise) {
    miseCache.set(key, { at: Date.now(), value: undefined });
    return undefined;
  }

  const parsedEnv: Record<string, string> = {};
  const envOut = await execFileOutput(mise, ["env", "--json"], workDir, env);
  if (envOut) {
    try {
      const raw: unknown = JSON.parse(envOut);
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        for (const [k, v] of Object.entries(raw)) {
          if (typeof v === "string") parsedEnv[k] = v;
        }
      }
    } catch {
      // Ignore malformed output.
    }
  }

  let agyPath: string | undefined;
  const whichOut = (
    await execFileOutput(mise, ["which", "agy"], workDir, { ...env, ...parsedEnv })
  )?.trim();
  if (whichOut && !whichOut.includes(".asar") && isExecutableFile(whichOut)) {
    agyPath = whichOut;
  }

  const value: MiseResolution | undefined =
    Object.keys(parsedEnv).length > 0 || agyPath
      ? { env: parsedEnv, ...(agyPath ? { agyPath } : {}) }
      : undefined;
  miseCache.set(key, { at: Date.now(), value });
  return value;
}

export type AntigravityLaunchContext = {
  /** Effective normalized Enterprise config, if any. */
  config: AntigravityEnterpriseConfig | undefined;
  /** Effective authentication mode (`"oauth"` by default, or `"adc"` for headless GCP ADC). */
  authMode: AntigravityAuthMode;
  /** True when the account explicitly configured `profileHome`, which takes precedence over any stale folder sign-in. */
  hasExplicitProfileHome: boolean;
  /** Whether this context carries Gemini Enterprise / GCP backing. */
  enterpriseBacked: boolean;
  /** Resolved `agy` executable path, or undefined if missing. */
  executable: string | undefined;
  /** Launch environment with Mise and Enterprise GCP variables applied. */
  env: NodeJS.ProcessEnv;
  /**
   * Environment carrying the `HOME` / `USERPROFILE` that holds this profile's
   * `.gemini/antigravity-cli/antigravity-oauth-token` for `linkAgyOwnSignIn`.
   * Isolated from the personal `$HOME` whenever an Enterprise `profileHome` or
   * `profile` is active.
   */
  tokenEnv: NodeJS.ProcessEnv;
  /**
   * True when an Enterprise `profile` was requested whose home folder is not
   * known on disk, so `linkAgyOwnSignIn` must NOT link the personal `$HOME`'s
   * token into `--gemini-dir`.
   */
  skipDefaultTokenLink: boolean;
  /**
   * Resolved `workDir` on disk when configured, used as process `cwd` for
   * non-project spawns (`checkSignIn`, `programServed`, `programLogin`,
   * `readUsageReport`, and First Mate seat sessions) so directory-scoped
   * wrappers and Mise hooks activate cleanly.
   */
  processCwd: string | undefined;
  /** The user's real home directory before any `profileHome` override. */
  userHome: string;
};

export type ResolveAntigravityLaunchOptions = {
  platform?: NodeJS.Platform;
  isExecutable?: (path: string) => boolean;
  isDir?: (path: string | undefined) => path is string;
  mise?: MiseResolver;
};

function buildAntigravityLaunchContext(
  baseEnv: NodeJS.ProcessEnv,
  rawConfig: AntigravityEnterpriseConfig | null | undefined,
  options: ResolveAntigravityLaunchOptions,
  mise: MiseResolution | undefined,
  validWorkDir: string | undefined,
): AntigravityLaunchContext {
  const platform = options.platform ?? hostPlatform();
  const isWindows = platform === "win32";
  const pathMod = isWindows ? win32 : posix;
  const checkDir = options.isDir ?? isDirectory;
  const userHome = (isWindows ? baseEnv.USERPROFILE : baseEnv.HOME) ?? homedir();

  const config = normalizeAntigravityEnterprise(rawConfig) ?? readEnvAntigravityEnterprise(baseEnv);
  const authMode: AntigravityAuthMode = isAntigravityAdcConfig(config) ? "adc" : "oauth";
  const isAdc = authMode === "adc";
  const explicitCommand = expandUserPath(config?.command, userHome, platform);
  const explicitProfileHome = expandUserPath(config?.profileHome, userHome, platform);
  const explicitCredentials = expandUserPath(config?.credentialsPath, userHome, platform);
  const miseEnv = mise?.env ?? {};

  const mergedPath = mergeSearchPaths(baseEnv.PATH, miseEnv.PATH, pathMod.delimiter, isWindows);
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    ...miseEnv,
    ...(mergedPath ? { PATH: mergedPath } : {}),
  };

  const profile = config?.profile ?? miseEnv.AGY_PROFILE;
  if (profile) env.AGY_PROFILE = profile;

  const project = config?.project ?? miseEnv.GOOGLE_CLOUD_PROJECT ?? miseEnv.CLOUDSDK_CORE_PROJECT;
  if (project) {
    env.GOOGLE_CLOUD_PROJECT = project;
    env.GOOGLE_CLOUD_QUOTA_PROJECT = config?.project
      ? project
      : (miseEnv.GOOGLE_CLOUD_QUOTA_PROJECT ?? project);
    env.CLOUDSDK_CORE_PROJECT = config?.project
      ? project
      : (miseEnv.CLOUDSDK_CORE_PROJECT ?? project);
  }

  const location =
    config?.location ??
    (project || isAdc ? (miseEnv.GOOGLE_CLOUD_LOCATION ?? "global") : undefined);
  if (location) env.GOOGLE_CLOUD_LOCATION = location;

  const credentials = explicitCredentials ?? miseEnv.GOOGLE_APPLICATION_CREDENTIALS;
  if (credentials) env.GOOGLE_APPLICATION_CREDENTIALS = credentials;

  if (isAdc) {
    env.AGY_ADC_AUTH = "true";
    if (!config?.profile) delete env.AGY_PROFILE;
  } else {
    // Never let an ambient AGY_ADC_AUTH=true (e.g. from a shell or Mise env)
    // hijack an OAuth Antigravity account onto ADC.
    delete env.AGY_ADC_AUTH;
  }

  const extraPathDirs: string[] = [];
  if (miseEnv.PATH) {
    for (const dir of miseEnv.PATH.split(pathMod.delimiter)) {
      if (dir) extraPathDirs.push(dir);
    }
  }
  if (mise?.agyPath) extraPathDirs.push(dirname(mise.agyPath));
  if (!isWindows) {
    extraPathDirs.push(
      posix.join(userHome, ".local", "share", "mise", "shims"),
      posix.join(userHome, ".local", "share", "mise", "installs", "antigravity-cli", "latest"),
    );
  }

  // Resolve `agy` before overriding `HOME` to `profileHome` so `~/.local/bin/agy`
  // still resolves in the user's real home folder.
  const executable = resolveAgyExecutable(env, {
    platform,
    userHome,
    ...(options.isExecutable ? { isExecutable: options.isExecutable } : {}),
    ...(explicitCommand ? { command: explicitCommand } : {}),
    ...(extraPathDirs.length > 0 ? { extraPathDirs } : {}),
  });

  // Determine the isolated profile home holding `.gemini/antigravity-cli/antigravity-oauth-token`.
  let effectiveProfileHome = explicitProfileHome;
  if (!effectiveProfileHome) {
    const miseHome = isWindows ? miseEnv.USERPROFILE : miseEnv.HOME;
    if (miseHome && miseHome !== userHome) effectiveProfileHome = miseHome;
  }
  if (!effectiveProfileHome && profile) {
    const candidate = pathMod.join(userHome, ".gemini-profiles", profile);
    if (checkDir(candidate)) effectiveProfileHome = candidate;
  }

  if (effectiveProfileHome) {
    env.HOME = effectiveProfileHome;
    if (isWindows) env.USERPROFILE = effectiveProfileHome;
    if (!isAdc) {
      // Keep explicit profileHome isolated on macOS as well as Linux by forcing file-token storage.
      env[ANTIGRAVITY_FILE_TOKEN_ENV] = ANTIGRAVITY_FILE_TOKEN_VALUE;
    }
  }

  // On Linux, isolate ADC and profileHome runs from the personal desktop D-Bus
  // keyring so agy reads only its ADC file or isolated profile token.
  if (platform === "linux" && (isAdc || effectiveProfileHome)) {
    env.DBUS_SESSION_BUS_ADDRESS = "disabled:";
  }

  const tokenHome = effectiveProfileHome ?? userHome;
  const tokenEnv: NodeJS.ProcessEnv = {
    ...env,
    HOME: tokenHome,
    ...(isWindows ? { USERPROFILE: tokenHome } : {}),
  };
  // ADC never uses OAuth file tokens; likewise when a named profile was requested
  // (`AGY_PROFILE`) without a known separate home folder, never link the personal
  // `$HOME`'s token into `--gemini-dir`.
  const skipDefaultTokenLink = isAdc || Boolean(profile && !effectiveProfileHome);

  const enterpriseBacked = Boolean(
    hasAntigravityEnterpriseConfig(config) &&
      (isAdc ||
        project ||
        credentials ||
        profile ||
        effectiveProfileHome ||
        validWorkDir ||
        miseEnv.GEMINI_API_KEY ||
        miseEnv.GOOGLE_GENAI_USE_VERTEXAI),
  );

  // For consumer/non-Enterprise Antigravity accounts, explicitly pin AGY_PROFILE=personal
  // (when unset) so directory-aware `agy` wrappers never misroute a work-repo cwd onto
  // an Enterprise profile when Infinitary selected the personal AI Ultra account.
  if (!enterpriseBacked && !env.AGY_PROFILE) {
    env.AGY_PROFILE = "personal";
  }

  return {
    config,
    authMode,
    hasExplicitProfileHome: Boolean(explicitProfileHome),
    enterpriseBacked,
    executable,
    env,
    tokenEnv,
    skipDefaultTokenLink,
    processCwd: validWorkDir,
    userHome,
  };
}

/**
 * Synchronous resolution (for non-blocking capability probes like `installed()`
 * and unit tests with an injected synchronous `mise` function): never spawns a
 * child process on the main thread, reading `miseCache` when already warm.
 */
export function resolveAntigravityLaunchContext(
  baseEnv: NodeJS.ProcessEnv,
  rawConfig?: AntigravityEnterpriseConfig | null,
  options: ResolveAntigravityLaunchOptions = {},
): AntigravityLaunchContext {
  const platform = options.platform ?? hostPlatform();
  const isWindows = platform === "win32";
  const checkDir = options.isDir ?? isDirectory;
  const userHome = (isWindows ? baseEnv.USERPROFILE : baseEnv.HOME) ?? homedir();
  const config = normalizeAntigravityEnterprise(rawConfig) ?? readEnvAntigravityEnterprise(baseEnv);
  const workDir = expandUserPath(config?.workDir, userHome, platform);
  const validWorkDir = checkDir(workDir) ? workDir : undefined;

  let mise: MiseResolution | undefined;
  if (validWorkDir) {
    if (options.mise) {
      const candidate = options.mise(validWorkDir, baseEnv);
      if (!(candidate instanceof Promise)) mise = candidate;
    } else {
      const cached = readCachedMise(platform, validWorkDir, baseEnv);
      if (cached.hit) mise = cached.value;
    }
  }
  return buildAntigravityLaunchContext(baseEnv, rawConfig, options, mise, validWorkDir);
}

/**
 * Asynchronous resolution used before every real `agy` spawn (`login`,
 * `checkOffers`, `logout`, `readUsageReport`, and `AntigravitySession.connect`),
 * resolving `mise env --json` and `mise which agy` off the main thread.
 */
export async function resolveAntigravityLaunchContextAsync(
  baseEnv: NodeJS.ProcessEnv,
  rawConfig?: AntigravityEnterpriseConfig | null,
  options: ResolveAntigravityLaunchOptions = {},
): Promise<AntigravityLaunchContext> {
  const platform = options.platform ?? hostPlatform();
  const isWindows = platform === "win32";
  const checkDir = options.isDir ?? isDirectory;
  const userHome = (isWindows ? baseEnv.USERPROFILE : baseEnv.HOME) ?? homedir();
  const config = normalizeAntigravityEnterprise(rawConfig) ?? readEnvAntigravityEnterprise(baseEnv);
  const workDir = expandUserPath(config?.workDir, userHome, platform);
  const validWorkDir = checkDir(workDir) ? workDir : undefined;

  const mise = validWorkDir
    ? await (options.mise ?? ((dir, env) => defaultMiseResolverAsync(dir, env, platform)))(
        validWorkDir,
        baseEnv,
      )
    : undefined;
  return buildAntigravityLaunchContext(baseEnv, rawConfig, options, mise, validWorkDir);
}

function mergeSearchPaths(
  basePath: string | undefined,
  misePath: string | undefined,
  delimiter: string,
  isWindows: boolean,
): string | undefined {
  if (!misePath) return basePath;
  if (!basePath) return misePath;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of [...misePath.split(delimiter), ...basePath.split(delimiter)]) {
    if (!part) continue;
    const key = isWindows ? part.toLowerCase() : part;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(part);
  }
  return out.join(delimiter);
}
