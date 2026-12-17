import type { AgentRegistrySyncInput, AgentRegistrySyncResult } from "@shared/agentRegistry";
import type {
  IntegrationOwnApp,
  IntegrationSettingsPatch,
  IntegrationsView,
} from "@shared/integrations";
import { classifyDefaultOffTools, normalizeEndpointUrl } from "./agentRegistry";
import type { McpGoogleAuthInput } from "./googleAuth";

/** Pre-authorized batch handle returned by `AgentRegistrySyncTarget.authorizeGoogleOAuth`. */
export type AgentRegistryGoogleOAuthBatch = {
  bundle: unknown;
  release: () => Promise<void>;
};

/** Minimal subset of `IntegrationsService` needed to sync Agent Registry servers. */
export type AgentRegistrySyncTarget = {
  view: () => IntegrationsView;
  add: (
    kind: "mcp",
    input: { name: string; runs: string; googleAuth?: McpGoogleAuthInput },
    signIn?: boolean,
    attempt?: string,
    app?: IntegrationOwnApp,
    preauthorized?: unknown,
  ) => Promise<{ id: string; view: IntegrationsView }>;
  configure: (id: string, patch: IntegrationSettingsPatch) => IntegrationsView;
  authorizeGoogleOAuth?: (options: {
    scopes?: readonly string[];
    attempt?: string;
    app?: IntegrationOwnApp;
  }) => Promise<AgentRegistryGoogleOAuthBatch>;
};

/**
 * Syncs selected Agent Registry MCP servers into `IntegrationsService`:
 * - Idempotently skips servers whose endpoint URL is already connected.
 * - Runs one combined-scope Google OAuth sign-in across all selected
 *   `google-oauth` servers when `signIn` is true and `authorizeGoogleOAuth`
 *   is available, passing the shared pre-authorized bundle into each `add()`.
 * - Passes the classified `googleAuth` mode (`google-oauth` or `gcloud-id-token`)
 *   to `mcpIntegration` via `IntegrationsService.add`.
 * - Turns destructive/live-send tools (and any explicitly denied actions) Off
 *   on initial sync via `IntegrationsService.configure`.
 */
export async function syncAgentRegistryServers(
  input: AgentRegistrySyncInput,
  target: AgentRegistrySyncTarget,
): Promise<AgentRegistrySyncResult> {
  const existingRuns = new Set<string>();
  for (const row of target.view().integrations) {
    if (row.kind === "mcp" && row.runs) {
      existingRuns.add(normalizeEndpointUrl(row.runs));
    }
  }

  const added: AgentRegistrySyncResult["added"] = [];
  const skipped: AgentRegistrySyncResult["skipped"] = [];
  const failed: AgentRegistrySyncResult["failed"] = [];

  const pendingGoogleOAuthServers = input.servers.filter(
    (server) =>
      server.authMode === "google-oauth" && !existingRuns.has(normalizeEndpointUrl(server.runs)),
  );

  let sharedGoogleBatch: AgentRegistryGoogleOAuthBatch | undefined;
  let sharedGoogleError: string | undefined;

  if (
    input.signIn === true &&
    pendingGoogleOAuthServers.length > 0 &&
    target.authorizeGoogleOAuth
  ) {
    const combinedScopes: string[] = [];
    const seenScopes = new Set<string>();
    for (const server of pendingGoogleOAuthServers) {
      for (const rawScope of server.scopes ?? []) {
        const scope = rawScope.trim();
        if (!scope || seenScopes.has(scope)) continue;
        seenScopes.add(scope);
        combinedScopes.push(scope);
      }
    }
    try {
      sharedGoogleBatch = await target.authorizeGoogleOAuth({
        ...(combinedScopes.length > 0 ? { scopes: combinedScopes } : {}),
        ...(input.attempt ? { attempt: input.attempt } : {}),
        ...(input.app ? { app: input.app } : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // i18n-exempt: fallback provider error string
      sharedGoogleError = message.slice(0, 512) || "Could not sign in with Google.";
    }
  }

  try {
    for (const server of input.servers) {
      const normalizedRuns = normalizeEndpointUrl(server.runs);
      if (existingRuns.has(normalizedRuns)) {
        skipped.push({
          name: server.name,
          // i18n-exempt: sync summary reason
          reason: "Already connected",
        });
        continue;
      }

      if (server.authMode === "google-oauth" && sharedGoogleError) {
        failed.push({
          name: server.name,
          error: sharedGoogleError,
        });
        continue;
      }

      const googleAuth: McpGoogleAuthInput | undefined =
        server.authMode === "google-oauth"
          ? {
              mode: "google-oauth",
              ...(server.scopes && server.scopes.length > 0 ? { scopes: server.scopes } : {}),
              ...(server.quotaProject ? { quotaProject: server.quotaProject } : {}),
            }
          : server.authMode === "gcloud-id-token"
            ? {
                mode: "gcloud-id-token",
                ...(server.impersonateServiceAccount
                  ? {
                      impersonateServiceAccount: server.impersonateServiceAccount,
                      audience: new URL(server.runs).origin,
                    }
                  : {}),
                ...(server.quotaProject ? { quotaProject: server.quotaProject } : {}),
              }
            : undefined;

      try {
        const sharedBundle =
          server.authMode === "google-oauth" ? sharedGoogleBatch?.bundle : undefined;
        const { id, view } = await target.add(
          "mcp",
          {
            name: server.name,
            runs: server.runs,
            ...(googleAuth ? { googleAuth } : {}),
          },
          sharedBundle !== undefined ? false : input.signIn === true,
          input.attempt,
          server.authMode === "google-oauth" && sharedBundle === undefined ? input.app : undefined,
          sharedBundle,
        );
        existingRuns.add(normalizedRuns);

        const addedRow = view.integrations.find((row) => row.id === id);
        const disabledActions = addedRow
          ? classifyDefaultOffTools(
              addedRow.actions.map((action) => ({
                name: action.name,
                effect: action.effect,
              })),
              {
                includeDestructive: input.defaultOffDestructive !== false,
                extraDeny: server.offActions,
              },
            )
          : [];

        if (disabledActions.length > 0) {
          const actionsPatch: Record<string, boolean> = {};
          for (const action of disabledActions) actionsPatch[action] = false;
          target.configure(id, { actions: actionsPatch });
        }

        added.push({
          id,
          name: addedRow?.name ?? server.name,
          disabledActions,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failed.push({
          name: server.name,
          // i18n-exempt: fallback provider error string
          error: message.slice(0, 512) || "Could not connect server.",
        });
      }
    }
  } finally {
    await sharedGoogleBatch?.release();
  }

  return {
    added,
    skipped,
    failed,
    view: target.view(),
  };
}
