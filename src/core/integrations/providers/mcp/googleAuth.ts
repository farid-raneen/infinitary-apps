import { execFile } from "node:child_process";
import {
  type AuthorizationServerMetadata,
  type AuthProvider,
  SdkHttpError,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
import { gcpServiceAccountSchema } from "@shared/agentRegistry";
import { hostPlatform } from "../../../platform";
import { REDACTED } from "../../secrets";
import type { McpFetch } from "./guardedFetch";
import { findProgram } from "./program";
import {
  gcloudAudienceSchema,
  gcpQuotaProjectSchema,
  type McpGoogleAuthInput,
  McpGoogleAuthStore,
  type McpSavedGoogleAuth,
  type McpSavedSignIn,
  mcpGoogleAuthInputSchema,
} from "./store";

export {
  gcloudAudienceSchema,
  gcpQuotaProjectSchema,
  gcpServiceAccountSchema,
  type McpGoogleAuthInput,
  mcpGoogleAuthInputSchema,
};

/**
 * Google OAuth and Cloud Run OIDC ID token authentication for remote MCP
 * servers (docs/integrations.md, "Google OAuth and Cloud Run OIDC").
 *
 * Two generic modes are supported with no hardcoded URLs, projects or accounts:
 * - `google-oauth`: per-user 3-legged Google OAuth (refresh token and client
 *   secret kept in Secrets via the `mcp-sign-in` broker) with optional scopes
 *   and an optional `x-goog-user-project` quota project header.
 * - `gcloud-id-token`: Cloud Run IAM OIDC ID token minted via
 *   `gcloud auth print-identity-token` under `hostEnv()`, cached in memory for
 *   45 minutes, and redacted from every answer and refusal that leaves the
 *   service.
 */

export const GOOGLE_OAUTH_ISSUER = "https://accounts.google.com";
export const GOOGLE_OAUTH_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_OAUTH_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
export const GOOGLE_OAUTH_REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";

/**
 * Standard Google OAuth 2.0 authorization server metadata, used as a fallback
 * when a Google-hosted MCP endpoint does not expose RFC 9728 / RFC 8414
 * discovery documents.
 */
export const GOOGLE_DEFAULT_METADATA: AuthorizationServerMetadata = {
  issuer: GOOGLE_OAUTH_ISSUER,
  authorization_endpoint: GOOGLE_OAUTH_AUTH_ENDPOINT,
  token_endpoint: GOOGLE_OAUTH_TOKEN_ENDPOINT,
  revocation_endpoint: GOOGLE_OAUTH_REVOKE_ENDPOINT,
  response_types_supported: ["code"],
  token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
  code_challenge_methods_supported: ["S256"],
};

/** How long a minted Cloud Run OIDC ID token is kept in memory before re-minting. */
export const OIDC_TOKEN_TTL_MS = 45 * 60_000;

/** How long one `gcloud auth print-identity-token` invocation may take. */
const GCLOUD_TIMEOUT_MS = 15_000;

/** Google Cloud SDK's allowlisted user OAuth client ID accepted by Cloud Run IAM. */
export const GCLOUD_SDK_CLIENT_ID = "32555940559.apps.googleusercontent.com";

/**
 * Decodes the `aud` claim from a JWT payload without verifying its signature,
 * used only to diagnose Cloud Run IAM 401/403 refusals on bare user tokens.
 */
export function decodeJwtAudience(token: string): string | undefined {
  const parts = token.split(".");
  if (parts.length < 2 || !parts[1]) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as {
      aud?: unknown;
    };
    return typeof payload?.aud === "string" && payload.aud.length > 0 ? payload.aud : undefined;
  } catch {
    return undefined;
  }
}

/** Mints a Google Cloud OIDC ID token for a Cloud Run IAM-protected MCP server. */
export type GcloudIdTokenMinter = (options: {
  audience?: string;
  impersonateServiceAccount?: string;
  env: NodeJS.ProcessEnv;
}) => Promise<string>;

const WINDOWS_BATCH = /\.(?:bat|cmd)$/i;
const UNSAFE_BATCH_PATH_CHARS = /["\r\n%&|<>^!]/;

function envLookupCaseInsensitive(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (env[name] !== undefined) return env[name];
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) if (key.toUpperCase() === upper) return value;
  return undefined;
}

/**
 * Builds the cross-platform `execFile` invocation for `gcloud auth print-identity-token`.
 * On Windows `.cmd`/`.bat` wrappers, resolves `COMSPEC` case-insensitively and
 * builds a single outer-quoted `/d /s /c` command with `windowsVerbatimArguments`
 * so paths containing spaces and parentheses (such as `Program Files (x86)`)
 * work safely while rejecting unsafe batch metacharacters.
 */
export function gcloudSpawnSpec(
  foundPath: string,
  audience: string | undefined,
  env: NodeJS.ProcessEnv,
  platform: string = hostPlatform(),
  impersonateServiceAccount?: string,
): { file: string; args: string[]; windowsVerbatimArguments: boolean } {
  if (audience !== undefined) gcloudAudienceSchema.parse(audience);
  if (impersonateServiceAccount !== undefined)
    gcpServiceAccountSchema.parse(impersonateServiceAccount);
  const gcloudArgs = [
    "auth",
    "print-identity-token",
    ...(impersonateServiceAccount
      ? [`--impersonate-service-account=${impersonateServiceAccount}`]
      : []),
    ...(audience ? [`--audiences=${audience}`] : []),
  ];
  const isWindowsBatch = platform === "win32" && WINDOWS_BATCH.test(foundPath);
  if (!isWindowsBatch)
    return { file: foundPath, args: gcloudArgs, windowsVerbatimArguments: false };
  if (UNSAFE_BATCH_PATH_CHARS.test(foundPath)) {
    // i18n-exempt: provider error string matching mcpIntegration's own English error messages
    throw new Error("Google Cloud CLI (gcloud) path contains unsupported characters.");
  }
  const comspec = envLookupCaseInsensitive(env, "COMSPEC") || "cmd.exe";
  const command = `""${foundPath}" ${gcloudArgs.join(" ")}"`;
  return {
    file: comspec,
    args: ["/d", "/s", "/c", command],
    windowsVerbatimArguments: true,
  };
}

/**
 * Mint an OIDC ID token via `gcloud auth print-identity-token` using the
 * caller's `hostEnv()`, resolving `gcloud` across platforms (including
 * `gcloud.cmd` on Windows via `findProgram` and `cmd.exe`, without a shell on
 * POSIX or `.exe`). Throws plain words on failure without exposing tokens.
 */
export function mintGcloudIdToken(options: {
  audience?: string;
  impersonateServiceAccount?: string;
  env: NodeJS.ProcessEnv;
}): Promise<string> {
  const found = findProgram("gcloud", { cwd: process.cwd(), env: options.env });
  if (!("found" in found)) {
    // i18n-exempt: provider error string matching mcpIntegration's own English error messages
    return Promise.reject(
      new Error("Google Cloud CLI (gcloud) could not be found on this computer."),
    );
  }
  let spec: ReturnType<typeof gcloudSpawnSpec>;
  try {
    spec = gcloudSpawnSpec(
      found.found,
      options.audience,
      options.env,
      undefined,
      options.impersonateServiceAccount,
    );
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
  return new Promise((resolve, reject) => {
    execFile(
      spec.file,
      spec.args,
      {
        env: options.env,
        timeout: GCLOUD_TIMEOUT_MS,
        maxBuffer: 64 * 1024,
        windowsHide: true,
        ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      },
      (error, stdout) => {
        if (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT") {
            // i18n-exempt: provider error string matching mcpIntegration's own English error messages
            reject(new Error("Google Cloud CLI (gcloud) could not be found on this computer."));
            return;
          }
          // i18n-exempt: provider error string matching mcpIntegration's own English error messages
          reject(
            new Error(
              "Could not mint a Google Cloud identity token with gcloud. Check that you are signed in with gcloud auth login.",
            ),
          );
          return;
        }
        const token = stdout.trim();
        if (!token || /[\r\n\s]/.test(token)) {
          // i18n-exempt: provider error string matching mcpIntegration's own English error messages
          reject(new Error("gcloud returned an unusable identity token."));
          return;
        }
        resolve(token);
      },
    );
  });
}

/**
 * In-memory cache of minted Cloud Run OIDC ID tokens, keyed by server id.
 * Deduplicates concurrent mints, expires tokens after `ttlMs` (default 45 min),
 * guards against invalidate/forget races, and remembers minted tokens so
 * `redact()` strips them even after invalidation or expiry.
 */
export class GcloudIdTokenCache {
  private readonly cached = new Map<string, { token: string; expiresAt: number }>();
  private readonly pending = new Map<string, Promise<string>>();
  private readonly seen = new Map<string, Set<string>>();
  private readonly latest = new Map<string, string>();
  private readonly ttlMs: number;
  private readonly mint: GcloudIdTokenMinter;
  private readonly env: () => NodeJS.ProcessEnv;
  private readonly now: () => number;

  constructor(options: {
    env: () => NodeJS.ProcessEnv;
    now: () => number;
    mint?: GcloudIdTokenMinter;
    ttlMs?: number;
  }) {
    this.env = options.env;
    this.now = options.now;
    this.mint = options.mint ?? mintGcloudIdToken;
    this.ttlMs = options.ttlMs ?? OIDC_TOKEN_TTL_MS;
  }

  async token(id: string, audience?: string, impersonateServiceAccount?: string): Promise<string> {
    const held = this.cached.get(id);
    if (held && held.expiresAt > this.now()) return held.token;
    const running = this.pending.get(id);
    if (running) return running;
    let made: Promise<string> | undefined;
    made = (async () => {
      const minted = await this.mint({
        ...(audience ? { audience } : {}),
        ...(impersonateServiceAccount ? { impersonateServiceAccount } : {}),
        env: this.env(),
      });
      let history = this.seen.get(id);
      if (!history) {
        history = new Set<string>();
        this.seen.set(id, history);
      }
      history.add(minted);
      this.latest.set(id, minted);
      // Only cache if this mint was not invalidated or forgotten while in flight.
      if (this.pending.get(id) === made) {
        this.cached.set(id, { token: minted, expiresAt: this.now() + this.ttlMs });
      }
      return minted;
    })().finally(() => {
      if (this.pending.get(id) === made) this.pending.delete(id);
    });
    this.pending.set(id, made);
    return made;
  }

  lastToken(id: string): string | undefined {
    return this.latest.get(id);
  }

  invalidate(id: string): void {
    this.cached.delete(id);
    this.pending.delete(id);
  }

  forget(id: string): void {
    this.cached.delete(id);
    this.pending.delete(id);
    this.seen.delete(id);
    this.latest.delete(id);
  }

  tokens(): Iterable<string> {
    const all = new Set<string>();
    for (const history of this.seen.values()) for (const token of history) all.add(token);
    for (const entry of this.cached.values()) all.add(entry.token);
    return all;
  }
}

/**
 * Owns per-server Google auth sidecar state (`mcp-google-auth.json`), pending
 * additions, `x-goog-user-project` header injection, Cloud Run OIDC ID token
 * caching, and redaction so `mcpIntegration.ts` stays focused on MCP lifecycle.
 */
export function createGoogleAuthManager(options: {
  root: string;
  env: () => NodeJS.ProcessEnv;
  now: () => number;
  mintIdToken?: GcloudIdTokenMinter;
  onUnavailable: (id: string) => void;
  wrapError: (message: string) => Error;
}) {
  const store = new McpGoogleAuthStore(options.root);
  const launched = store.read();
  let entries = launched ?? [];
  let leftUnreadable = false;
  const pending = new Map<string, McpSavedGoogleAuth>();
  const idTokens = new GcloudIdTokenCache({
    env: options.env,
    now: options.now,
    ...(options.mintIdToken ? { mint: options.mintIdToken } : {}),
  });

  const save = (next: McpSavedGoogleAuth[]) => {
    entries = next;
    if (launched !== undefined) {
      store.write(entries);
      return;
    }
    if (!leftUnreadable) {
      leftUnreadable = true;
      console.warn(
        "[integrations] the MCP Google auth file could not be read; leaving it as it is",
      );
    }
  };

  const of = (id: string): McpSavedGoogleAuth | undefined =>
    pending.get(id) ?? entries.find((entry) => entry.id === id);

  const authProvider = (id: string): AuthProvider => ({
    token: async () => {
      const auth = of(id);
      if (auth?.mode !== "gcloud-id-token") return undefined;
      try {
        return await idTokens.token(id, auth.audience, auth.impersonateServiceAccount);
      } catch (error) {
        options.onUnavailable(id);
        throw options.wrapError(error instanceof Error ? error.message : String(error));
      }
    },
    onUnauthorized: async () => {
      const auth = of(id);
      if (auth?.mode !== "gcloud-id-token") return;
      idTokens.invalidate(id);
      try {
        await idTokens.token(id, auth.audience, auth.impersonateServiceAccount);
      } catch (error) {
        options.onUnavailable(id);
        throw options.wrapError(error instanceof Error ? error.message : String(error));
      }
    },
  });

  return {
    of,
    setPending: (entry: McpSavedGoogleAuth) => pending.set(entry.id, entry),
    clearPending: (id: string) => pending.delete(id),
    commitPending: (id: string) => {
      const made = pending.get(id);
      if (made) save([...entries.filter((entry) => entry.id !== id), made]);
      pending.delete(id);
    },
    invalidate: (id: string) => idTokens.invalidate(id),
    remove: (id: string) => {
      idTokens.forget(id);
      if (entries.some((entry) => entry.id === id))
        save(entries.filter((entry) => entry.id !== id));
    },
    pruneOrphans: (serverIds: ReadonlySet<string>) => {
      if (launched === undefined) return;
      if (entries.some((entry) => !serverIds.has(entry.id)))
        save(entries.filter((entry) => serverIds.has(entry.id)));
    },
    wrapFetch: (id: string, baseFetch: McpFetch): McpFetch => {
      const quotaProject = of(id)?.quotaProject;
      if (!quotaProject) return baseFetch;
      return (url, init) => {
        const headers = new Headers(init?.headers);
        headers.set("x-goog-user-project", quotaProject);
        return baseFetch(url, { ...init, headers });
      };
    },
    authProvider,
    /**
     * Google revokes the entire (account, client) grant rather than one token,
     * so skip calling Google's revocation endpoint while another kept or
     * pending sign-in still shares the same clientId and issuer.
     */
    sharesGoogleGrant: (signIn: McpSavedSignIn, others: Iterable<McpSavedSignIn>): boolean => {
      const signInIsGoogle =
        signIn.revoke === GOOGLE_OAUTH_REVOKE_ENDPOINT || of(signIn.id)?.mode === "google-oauth";
      for (const entry of others) {
        if (entry === signIn) continue;
        if (entry.clientId !== signIn.clientId || entry.issuer !== signIn.issuer) continue;
        const entryIsGoogle =
          entry.revoke === GOOGLE_OAUTH_REVOKE_ENDPOINT || of(entry.id)?.mode === "google-oauth";
        if (signInIsGoogle || entryIsGoogle) return true;
      }
      return false;
    },
    /** A Cloud Run IAM server refused the minted OIDC ID token even after retry. */
    refusedError: (id: string, name: string, error: unknown): Error | undefined => {
      const auth = of(id);
      if (auth?.mode !== "gcloud-id-token") return undefined;
      if (
        error instanceof UnauthorizedError ||
        (SdkHttpError.isInstance(error) && (error.status === 401 || error.status === 403))
      ) {
        options.onUnavailable(id);
        if (!auth.impersonateServiceAccount) {
          const last = idTokens.lastToken(id);
          const aud = last ? decodeJwtAudience(last) : undefined;
          if (
            aud &&
            aud !== GCLOUD_SDK_CLIENT_ID &&
            aud !== auth.audience &&
            !aud.startsWith("https://")
          ) {
            // i18n-exempt: provider error string matching mcpIntegration's own English error messages
            return options.wrapError(
              `${name} refused the Google Cloud identity token: gcloud minted a token for OAuth client "${aud}", which Cloud Run IAM does not accept. Enter an invoker service account to impersonate or sign in with standard "gcloud auth login".`,
            );
          }
        }
        // i18n-exempt: provider error string matching mcpIntegration's own English error messages
        return options.wrapError(
          `${name} refused the Google Cloud identity token. Check your gcloud login and IAM permissions.`,
        );
      }
      return undefined;
    },
    redact: (text: string): string => {
      let out = text;
      for (const token of idTokens.tokens()) if (token) out = out.split(token).join(REDACTED);
      return out;
    },
  };
}
