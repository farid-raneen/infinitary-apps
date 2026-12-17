import type { AuthorizationServerMetadata } from "@modelcontextprotocol/client";
import type { IntegrationOwnApp } from "@shared/integrations";
import type { SignInReturnTo } from "../../../signInReturns";
import type { IntegrationSignInHandle } from "../../binding";
import type { IntegrationKeys } from "../../secrets";
import { GOOGLE_DEFAULT_METADATA } from "./googleAuth";
import { type McpResolver, readMcpDestination } from "./guardedFetch";
import { ownAppOf } from "./ownApp";
import { type McpIssued, McpSignInError, signInToServer } from "./signIn";
import type { McpSavedServer, McpSavedSignIn } from "./store";

/** Shared Secrets labels for a consolidated Google OAuth batch sign-in. */
// i18n-exempt: shared hidden Secrets entry labels, matching `<name> sign-in` / `<name> sign-in app`
export const SHARED_GOOGLE_SIGN_IN_LABEL = "Google MCP sign-in";
// i18n-exempt: shared hidden Secrets entry labels, matching `<name> sign-in` / `<name> sign-in app`
export const SHARED_GOOGLE_APP_LABEL = "Google MCP sign-in app";

/** Pre-authorized Google OAuth sign-in bundle shared across a batch of MCP servers. */
export type McpPreauthorizedSignIn = {
  facts: McpIssued["facts"];
  key?: string;
  clientKey?: string;
  accessToken: string;
  expiresAt?: number;
  ownApp?: true;
  network: NonNullable<McpSavedServer["network"]>;
};

export type GoogleBatchSignInDeps = {
  open?: (page: string, to: SignInReturnTo) => Promise<void>;
  keys?: IntegrationKeys;
  googleOAuthMetadata?: AuthorizationServerMetadata;
  resolve?: McpResolver;
  restrict: () => boolean;
  now: () => number;
  ownAppPort: number;
  stillNamed: (ref: string) => boolean;
  forgetSignIn: (
    signIn: McpSavedSignIn,
    network: NonNullable<McpSavedServer["network"]>,
    token: string | undefined,
    name: string,
    isGoogleOverride: boolean,
  ) => Promise<void>;
  wrapError: (message: string) => Error;
};

/**
 * Owns consolidated Google OAuth batch authorization: runs one combined-scope
 * `signInToServer` flow, stores one shared `clientKey` and refresh-token `key`
 * in Secrets (never overwriting an existing entry in place), and tracks active
 * batches until `release()` so early per-server failures do not revoke or
 * delete shared credentials before siblings commit.
 */
export function createGoogleBatchSignIn(deps: GoogleBatchSignInDeps) {
  const activeBatches = new Set<McpPreauthorizedSignIn>();

  return {
    isActive: (candidate: unknown): candidate is McpPreauthorizedSignIn =>
      Boolean(candidate && activeBatches.has(candidate as McpPreauthorizedSignIn)),
    stillNamed: (ref: string): boolean =>
      [...activeBatches].some((entry) => entry.key === ref || entry.clientKey === ref),
    activeSignIns: (): McpSavedSignIn[] =>
      [...activeBatches].map((batch, index) => ({
        id: `__batch_${index}`,
        ...batch.facts,
        ...(batch.clientKey ? { clientKey: batch.clientKey } : {}),
        ...(batch.key ? { key: batch.key } : {}),
        signedInAt: 0,
        ...(batch.ownApp ? { ownApp: true as const } : {}),
      })),
    authorize: async (
      authorizeOptions: { scopes?: readonly string[]; app?: IntegrationOwnApp },
      handle: IntegrationSignInHandle,
    ): Promise<{ bundle: McpPreauthorizedSignIn; release: () => Promise<void> }> => {
      const { open, keys } = deps;
      if (!open || !keys?.shown())
        throw deps.wrapError(
          // i18n-exempt: internal provider refusal matching signInFor()
          "Google MCP servers ask for a sign-in, which Infinitary keeps in Secrets. Secrets is not offered on this computer.",
        );
      const metadata = deps.googleOAuthMetadata ?? GOOGLE_DEFAULT_METADATA;
      const network: NonNullable<McpSavedServer["network"]> = deps.googleOAuthMetadata
        ? (await readMcpDestination(metadata.authorization_endpoint, deps.resolve, deps.restrict()))
            .mode
        : "public";
      const app = ownAppOf(authorizeOptions.app ?? handle.app, undefined, () => {
        // i18n-exempt: unreachable internal callback for a fresh batch sign-in
        throw new McpSignInError("No kept app secret for a new batch sign-in.");
      });
      const scopes = authorizeOptions.scopes?.length ? [...authorizeOptions.scopes] : undefined;
      const issued = await signInToServer({
        // i18n-exempt: provider display label for batch Google OAuth
        name: "Google MCP",
        server: metadata.issuer,
        network,
        challenge: {},
        signal: handle.signal,
        now: deps.now,
        ...(deps.resolve ? { resolve: deps.resolve } : {}),
        restrictLoopback: deps.restrict(),
        ...(app ? { app } : {}),
        appPort: deps.ownAppPort,
        googleOAuth: {
          skipDiscovery: true,
          ...(scopes ? { scopes } : {}),
          ...(deps.googleOAuthMetadata ? { metadata: deps.googleOAuthMetadata } : {}),
        },
        open: async (page, to) => {
          await open(page, to);
          handle.opened({ page, again: () => open(page, to) });
        },
      });
      const kept: string[] = [];
      const keep = async (label: string, value: string) => {
        // Omit `ref` so Secrets always allocates a fresh entry and never clobbers an existing client secret.
        const ref = await keys.keepHidden({ label, value: Buffer.from(value, "utf8") });
        if (ref) kept.push(ref);
        return ref;
      };
      const key = issued.refreshToken
        ? await keep(SHARED_GOOGLE_SIGN_IN_LABEL, issued.refreshToken)
        : undefined;
      const clientKey = issued.clientSecret
        ? await keep(
            SHARED_GOOGLE_APP_LABEL,
            issued.facts.clientAuth === "client_secret_basic"
              ? Buffer.from(`${issued.facts.clientId}:${issued.clientSecret}`, "utf8").toString(
                  "base64",
                )
              : issued.clientSecret,
          )
        : undefined;
      if ((issued.refreshToken && !key) || (issued.clientSecret && !clientKey)) {
        for (const ref of kept) await keys.forgetHidden(ref).catch(() => false);
        await deps.forgetSignIn(
          {
            id: "__batch",
            ...issued.facts,
            signedInAt: deps.now(),
            ...(app ? { ownApp: true as const } : {}),
          },
          network,
          issued.accessToken,
          // i18n-exempt: provider display label for batch Google OAuth
          "Google MCP",
          true,
        );
        throw deps.wrapError(
          // i18n-exempt: internal provider error matching signInFor()
          "Infinitary keeps a server's sign-in in Secrets, which is locked, not set up or cannot open now. Unlock or set it up in Settings → Secrets.",
        );
      }
      if (handle.signal.aborted) {
        await deps.forgetSignIn(
          {
            id: "__batch",
            ...issued.facts,
            ...(clientKey ? { clientKey } : {}),
            ...(key ? { key } : {}),
            signedInAt: deps.now(),
            ...(app ? { ownApp: true as const } : {}),
          },
          network,
          issued.accessToken,
          // i18n-exempt: provider display label for batch Google OAuth
          "Google MCP",
          true,
        );
        handle.signal.throwIfAborted();
      }
      const bundle: McpPreauthorizedSignIn = {
        facts: issued.facts,
        ...(key ? { key } : {}),
        ...(clientKey ? { clientKey } : {}),
        accessToken: issued.accessToken,
        ...(issued.expiresAt !== undefined ? { expiresAt: issued.expiresAt } : {}),
        ...(app ? { ownApp: true as const } : {}),
        network,
      };
      activeBatches.add(bundle);
      let released = false;
      const release = async () => {
        if (released) return;
        released = true;
        activeBatches.delete(bundle);
        const keyUsed = bundle.key ? deps.stillNamed(bundle.key) : false;
        const clientKeyUsed = bundle.clientKey ? deps.stillNamed(bundle.clientKey) : false;
        if (!keyUsed && !clientKeyUsed) {
          await deps.forgetSignIn(
            {
              id: "__batch",
              ...bundle.facts,
              ...(bundle.clientKey ? { clientKey: bundle.clientKey } : {}),
              ...(bundle.key ? { key: bundle.key } : {}),
              signedInAt: deps.now(),
              ...(bundle.ownApp ? { ownApp: true as const } : {}),
            },
            bundle.network,
            bundle.accessToken,
            // i18n-exempt: provider display label for batch Google OAuth
            "Google MCP",
            true,
          );
        }
      };
      return { bundle, release };
    },
  };
}
