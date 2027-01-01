import { z } from "zod";
import { integrationActionNameSchema } from "./integrationActionName";
import {
  integrationIdSchema,
  integrationNameSchema,
  integrationOwnAppSchema,
  integrationSignInAttemptSchema,
  integrationsViewSchema,
  MCP_RUNS_MAX,
} from "./integrations";

/**
 * Vertex AI Agent Registry MCP discovery and sync wire shapes
 * (docs/integrations.md, "Vertex AI Agent Registry").
 *
 * All schemas stay generic — no hardcoded project IDs, URLs or accounts — and
 * use plain JSON-Schema-expressible Zod types so `docs/contract.json` publishes
 * them cleanly.
 */

export const gcpProjectIdSchema = z.string().regex(
  /^[a-z0-9][a-z0-9-]{0,62}$/,
  // i18n-exempt: internal schema validation message
  "a Google Cloud project uses lowercase letters, digits and dashes",
);

/**
 * Google Cloud service account email safe for POSIX execFile and Windows
 * cmd.exe argument quoting (no whitespace, quotes, or shell metacharacters).
 */
export const gcpServiceAccountSchema = z
  .string()
  .max(256)
  .regex(
    /^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/,
    // i18n-exempt: internal schema validation message
    "a Google Cloud service account must be a valid email address",
  );

export const agentRegistryLocationSchema = z.string().regex(
  /^[a-z0-9][a-z0-9-]{0,62}$/,
  // i18n-exempt: internal schema validation message
  "a Google Cloud location uses lowercase letters, digits and dashes",
);

export const agentRegistryEngineIdSchema = z.string().regex(
  /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/,
  // i18n-exempt: internal schema validation message
  "an engine ID uses letters, digits, dots, underscores and dashes",
);

export const agentRegistryAuthModeSchema = z.enum(["google-oauth", "gcloud-id-token", "none"]);
export type AgentRegistryAuthMode = z.infer<typeof agentRegistryAuthModeSchema>;

export const agentRegistryServerStatusSchema = z.enum([
  "ready",
  "already-connected",
  "builtin",
  "unsupported-internal",
]);
export type AgentRegistryServerStatus = z.infer<typeof agentRegistryServerStatusSchema>;

export const agentRegistryDiscoverInputSchema = z
  .object({
    project: gcpProjectIdSchema,
    location: agentRegistryLocationSchema.optional(),
    engine: agentRegistryEngineIdSchema.optional(),
    quotaProject: gcpProjectIdSchema.optional(),
    probe: z.boolean().optional(),
  })
  .strict();
export type AgentRegistryDiscoverInput = z.infer<typeof agentRegistryDiscoverInputSchema>;

export const agentRegistryDiscoveredServerSchema = z
  .object({
    id: z.string().min(1).max(512),
    name: integrationNameSchema,
    resourceName: z.string().min(1).max(512),
    runs: z.string().min(1).max(MCP_RUNS_MAX).nullable(),
    authMode: agentRegistryAuthModeSchema,
    scopes: z.array(z.string().min(1).max(512)).max(64).optional(),
    quotaProject: gcpProjectIdSchema.optional(),
    status: agentRegistryServerStatusSchema,
    statusReason: z.string().min(1).max(256).optional(),
    defaultOffTools: z.array(integrationActionNameSchema).max(256),
    toolCount: z.number().int().min(0).max(4096).optional(),
  })
  .strict();
export type AgentRegistryDiscoveredServer = z.infer<typeof agentRegistryDiscoveredServerSchema>;

export const agentRegistryDiscoverResultSchema = z
  .object({
    project: gcpProjectIdSchema,
    location: agentRegistryLocationSchema,
    engine: agentRegistryEngineIdSchema.optional(),
    servers: z.array(agentRegistryDiscoveredServerSchema).max(512),
  })
  .strict();
export type AgentRegistryDiscoverResult = z.infer<typeof agentRegistryDiscoverResultSchema>;

export const agentRegistrySyncServerSchema = z
  .object({
    name: integrationNameSchema,
    runs: z.string().trim().min(1).max(MCP_RUNS_MAX),
    authMode: agentRegistryAuthModeSchema,
    scopes: z.array(z.string().trim().min(1).max(512)).min(1).max(64).optional(),
    quotaProject: gcpProjectIdSchema.optional(),
    impersonateServiceAccount: gcpServiceAccountSchema.optional(),
    offActions: z.array(integrationActionNameSchema).max(256).optional(),
  })
  .strict();
export type AgentRegistrySyncServer = z.infer<typeof agentRegistrySyncServerSchema>;

export const agentRegistrySyncInputSchema = z
  .object({
    servers: z.array(agentRegistrySyncServerSchema).min(1).max(64),
    signIn: z.boolean().optional(),
    attempt: integrationSignInAttemptSchema.optional(),
    app: integrationOwnAppSchema.optional(),
    defaultOffDestructive: z.boolean().optional(),
  })
  .strict();
export type AgentRegistrySyncInput = z.infer<typeof agentRegistrySyncInputSchema>;

export const agentRegistrySyncResultSchema = z
  .object({
    added: z
      .array(
        z
          .object({
            id: integrationIdSchema,
            name: integrationNameSchema,
            disabledActions: z.array(integrationActionNameSchema).max(256),
          })
          .strict(),
      )
      .max(64),
    skipped: z
      .array(
        z
          .object({
            name: integrationNameSchema,
            reason: z.string().min(1).max(256),
          })
          .strict(),
      )
      .max(64),
    failed: z
      .array(
        z
          .object({
            name: integrationNameSchema,
            error: z.string().min(1).max(512),
          })
          .strict(),
      )
      .max(64),
    view: integrationsViewSchema,
  })
  .strict();
export type AgentRegistrySyncResult = z.infer<typeof agentRegistrySyncResultSchema>;
