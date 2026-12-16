import { execFile } from "node:child_process";
import type { AuthorizationServerMetadata } from "@modelcontextprotocol/client";
import { z } from "zod";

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

/** Maximum recently minted OIDC tokens retained in memory solely for redaction. */
const REDACT_HISTORY_MAX = 32;

/**
 * A Google Cloud quota/billing project identifier sent as `x-goog-user-project`
 * (a project ID or project number). Restricted to safe token characters so no
 * header injection can reach the transport.
 */
export const gcpQuotaProjectSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9-]{0,62}$/,
    "a Google Cloud quota project uses lowercase letters, digits and dashes",
  );

export const mcpGoogleAuthInputSchema = z.discriminatedUnion("mode", [
  z
    .object({
      mode: z.literal("google-oauth"),
      /** OAuth scopes to request for this server; overrides discovered scopes when set. */
      scopes: z.array(z.string().trim().min(1).max(512)).min(1).max(64).optional(),
      /** Optional Google Cloud quota project sent as `x-goog-user-project`. */
      quotaProject: gcpQuotaProjectSchema.optional(),
    })
    .strict(),
  z
    .object({
      mode: z.literal("gcloud-id-token"),
      /**
       * Optional target audience passed as `--audiences=<audience>` (for
       * service accounts); omitted for user credentials, where `gcloud`
       * rejects `--audiences`.
       */
      audience: z.string().url().max(2048).optional(),
      /** Optional Google Cloud quota project sent as `x-goog-user-project`. */
      quotaProject: gcpQuotaProjectSchema.optional(),
    })
    .strict(),
]);
export type McpGoogleAuthInput = z.infer<typeof mcpGoogleAuthInputSchema>;

/** Mints a Google Cloud OIDC ID token for a Cloud Run IAM-protected MCP server. */
export type GcloudIdTokenMinter = (options: {
  audience?: string;
  env: NodeJS.ProcessEnv;
}) => Promise<string>;

/**
 * Mint an OIDC ID token via `gcloud auth print-identity-token` without a shell,
 * using the caller's `hostEnv()`. Throws plain words on failure without
 * exposing token material.
 */
export function mintGcloudIdToken(options: {
  audience?: string;
  env: NodeJS.ProcessEnv;
}): Promise<string> {
  const args = [
    "auth",
    "print-identity-token",
    ...(options.audience ? [`--audiences=${options.audience}`] : []),
  ];
  return new Promise((resolve, reject) => {
    execFile(
      "gcloud",
      args,
      {
        env: options.env,
        timeout: GCLOUD_TIMEOUT_MS,
        maxBuffer: 64 * 1024,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT") {
            reject(new Error("Google Cloud CLI (gcloud) could not be found on this computer."));
            return;
          }
          reject(
            new Error(
              "Could not mint a Google Cloud identity token with gcloud. Check that you are signed in with gcloud auth login.",
            ),
          );
          return;
        }
        const token = stdout.trim();
        if (!token || /[\r\n\s]/.test(token)) {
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
 * and remembers recently minted tokens so `redact()` strips them even after
 * invalidation or expiry.
 */
export class GcloudIdTokenCache {
  private readonly cached = new Map<string, { token: string; expiresAt: number }>();
  private readonly pending = new Map<string, Promise<string>>();
  private readonly seen: string[] = [];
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

  async token(id: string, audience?: string): Promise<string> {
    const held = this.cached.get(id);
    if (held && held.expiresAt > this.now()) return held.token;
    const running = this.pending.get(id);
    if (running) return running;
    const made = (async () => {
      const minted = await this.mint({ ...(audience ? { audience } : {}), env: this.env() });
      this.cached.set(id, { token: minted, expiresAt: this.now() + this.ttlMs });
      this.remember(minted);
      return minted;
    })().finally(() => {
      if (this.pending.get(id) === made) this.pending.delete(id);
    });
    this.pending.set(id, made);
    return made;
  }

  invalidate(id: string): void {
    this.cached.delete(id);
  }

  forget(id: string): void {
    this.cached.delete(id);
    this.pending.delete(id);
  }

  tokens(): Iterable<string> {
    const all = new Set<string>(this.seen);
    for (const entry of this.cached.values()) all.add(entry.token);
    return all;
  }

  private remember(token: string): void {
    const existing = this.seen.indexOf(token);
    if (existing !== -1) this.seen.splice(existing, 1);
    this.seen.push(token);
    if (this.seen.length > REDACT_HISTORY_MAX) this.seen.shift();
  }
}
