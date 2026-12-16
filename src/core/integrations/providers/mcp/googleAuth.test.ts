import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { mcpOwnAppReturn } from "@shared/integrations";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claimedPort } from "../../../../../tests/helpers/claimedPort";
import { allowIntegrationReads } from "../../../../../tests/helpers/integrationApprovals";
import { integrationKeys } from "../../../../../tests/helpers/integrationKeys";
import { serveSignIn } from "../../../../../tests/helpers/mcpSignInStandIn";
import { serveNotesHttp } from "../../../../../tests/helpers/mcpStandIn";
import { scratchDir } from "../../../../../tests/helpers/scratchDirs";
import { hostEnv } from "../../../hostEnv";
import { openInMemoryDatabase } from "../../../storage/db";
import { seedTask } from "../../../tasks/seedTask";
import { TaskService } from "../../../tasks/taskService";
import { atUtilityQos } from "../../../utilityQos";
import { IntegrationSettingsStore, IntegrationsService } from "../../index";
import { REDACTED } from "../../secrets";
import { mintGcloudIdToken, OIDC_TOKEN_TTL_MS } from "./googleAuth";
import { MCP_DATA_FENCE, mcpIntegration } from "./mcpIntegration";
import { McpGoogleAuthStore } from "./store";

/**
 * Intent: INA-4 / SCR-84 Piece 2 — Google OAuth (per-user 3LO +
 * x-goog-user-project + proactive sign-in when initialize returns HTTP 200)
 * and Cloud Run OIDC ID token auth (45-minute in-memory cache + token
 * redaction) for remote MCP servers, with Secrets-backed credential brokering
 * and mcp-data fencing.
 */

vi.setConfig({ testTimeout: 10_000 });

vi.mock("../../../utilityQos", async (importOriginal) =>
  (await import("../../../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

const task = { kind: "task", taskId: "task-1" } as const;
const APP_ID = "google-desktop-client-id.apps.googleusercontent.com";
const APP_SECRET = "google-desktop-client-secret-test";
const closing: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});

function createServiceWorld(options: {
  root: string;
  secrets: ReturnType<typeof integrationKeys>;
  open?: (page: string) => Promise<void>;
  ownAppPort?: number;
  now?: () => number;
  mintIdToken?: (opts: { audience?: string; env: NodeJS.ProcessEnv }) => Promise<string>;
  googleOAuthMetadata?: Parameters<typeof mcpIntegration>[0]["googleOAuthMetadata"];
}) {
  const db = openInMemoryDatabase();
  const tasks = new TaskService({ db, strict: true });
  seedTask(tasks, { id: task.taskId, title: "Inspect remote MCP server", status: "idle" });
  let service: IntegrationsService | undefined;
  const binding = mcpIntegration({
    root: options.root,
    env: () => hostEnv(),
    belowUi: (file, args) => atUtilityQos(file, args),
    cwd: () => options.root,
    version: "0.0.0-test",
    changed: () => service?.changed(),
    keys: options.secrets.keys,
    ...(options.open ? { open: options.open } : {}),
    ...(options.ownAppPort ? { ownAppPort: options.ownAppPort } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.mintIdToken ? { mintIdToken: options.mintIdToken } : {}),
    ...(options.googleOAuthMetadata ? { googleOAuthMetadata: options.googleOAuthMetadata } : {}),
  });
  const integrations = new IntegrationsService({
    bindings: [binding],
    store: new IntegrationSettingsStore(options.root),
    asks: {
      keep: (taskId, ask) => tasks.delivery.keepWriteAsk(taskId, ask),
      take: (taskId, askId) => tasks.delivery.takeWriteAsk(taskId, askId),
      record: (taskId, askId, outcome) =>
        tasks.delivery.recordWriteAskOutcome(taskId, askId, outcome),
    },
  });
  service = integrations;
  closing.push(
    () => {
      db.close();
    },
    () => integrations.dispose(),
  );
  return { service: integrations, binding };
}

describe("Google OAuth for remote MCP servers (INA-4 / SCR-84)", () => {
  it("signs in proactively with offline/consent, no RFC 8707 resource, x-goog-user-project, Secrets renewal, and mcp-data fencing", async () => {
    const port = await claimedPort();
    const root = scratchDir("mcp-google-oauth-");
    const secrets = integrationKeys();
    const seenHeaders: { auth?: string; quotaProject?: string }[] = [];

    // Serve an MCP server that allows unauthenticated initialize (HTTP 200),
    // matching 3LO Cloud Run servers, while recording Authorization and
    // x-goog-user-project headers on every request.
    const standIn = await serveSignIn(
      () =>
        serveNotesHttp("modern", undefined, (request: IncomingMessage, _reply: ServerResponse) => {
          if (request.method === "POST") {
            seenHeaders.push({
              auth: request.headers.authorization,
              quotaProject:
                typeof request.headers["x-goog-user-project"] === "string"
                  ? request.headers["x-goog-user-project"]
                  : undefined,
            });
          }
          return false;
        }),
      {
        register: false,
        clientAuth: "client_secret_post",
        noResource: true,
        ownApp: {
          id: APP_ID,
          redirect: mcpOwnAppReturn(port),
          secret: APP_SECRET,
        },
      },
    );
    closing.push(() => standIn.close());

    const pages: string[] = [];
    let browsed: Promise<string> | undefined;
    let clock = Date.UTC(2026, 10, 2, 9, 0, 0);
    const world = createServiceWorld({
      root,
      secrets,
      ownAppPort: port,
      now: () => clock,
      open: async (page) => {
        pages.push(page);
        browsed = standIn.browse(page);
      },
      // Point Google OAuth fallback metadata at the local stand-in issuer.
      googleOAuthMetadata: {
        issuer: standIn.issuer,
        authorization_endpoint: `${standIn.issuer}/authorize`,
        token_endpoint: `${standIn.issuer}/token`,
        revocation_endpoint: `${standIn.issuer}/revoke`,
        response_types_supported: ["code"],
        token_endpoint_auth_methods_supported: ["client_secret_post"],
        code_challenge_methods_supported: ["S256"],
      },
    });

    const scopes = ["openid", "email", "https://www.googleapis.com/auth/bigquery"];
    const quotaProject = "example-quota-project-123";
    const { id } = await world.service.add(
      "mcp",
      {
        name: "BigQuery",
        runs: standIn.url,
        googleAuth: {
          mode: "google-oauth",
          scopes,
          quotaProject,
        },
      },
      true,
      undefined,
      { clientId: APP_ID, clientSecret: APP_SECRET },
    );
    await browsed;
    expect(id).toBe("mcp-bigquery");

    // Verify Google OAuth authorization parameters: offline + consent + explicit scopes, no RFC 8707 resource.
    expect(pages).toHaveLength(1);
    const authUrl = new URL(pages[0] ?? "");
    expect(authUrl.searchParams.get("access_type")).toBe("offline");
    expect(authUrl.searchParams.get("prompt")).toBe("consent");
    expect(authUrl.searchParams.get("scope")).toBe(scopes.join(" "));
    expect(authUrl.searchParams.get("resource")).toBeNull();

    // Verify mcp.json stays backwards-compatible and mcp-google-auth.json (0600) stores the config without secrets.
    const mcpJson = readFileSync(join(root, "mcp.json"), "utf8");
    const googleAuthPath = join(root, "mcp-google-auth.json");
    const googleAuthJson = readFileSync(googleAuthPath, "utf8");
    expect(mcpJson).not.toContain("googleAuth");
    expect(mcpJson).not.toContain(APP_SECRET);
    expect(googleAuthJson).not.toContain(APP_SECRET);
    expect(statSync(googleAuthPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(googleAuthJson)).toEqual({
      servers: [
        {
          id: "mcp-bigquery",
          mode: "google-oauth",
          scopes,
          quotaProject,
        },
      ],
    });

    // Verify refresh token and client secret are hidden in Secrets alone.
    const entries = await secrets.entries();
    expect(entries.map((entry) => entry.label).sort()).toEqual([
      "BigQuery sign-in",
      "BigQuery sign-in app",
    ]);
    expect(entries.every((entry) => !entry.discoverable)).toBe(true);

    // Call a tool: verify Authorization Bearer + x-goog-user-project headers and mcp-data fencing.
    allowIntegrationReads(world.service);
    seenHeaders.length = 0;
    const answer = await world.service.call(
      task,
      "BigQuery",
      "list_notes",
      {},
      "List available notes.",
    );
    expect(answer.refused).toBeUndefined();
    expect(answer.text).toContain(`[[${MCP_DATA_FENCE} `);
    expect(answer.text).toContain(`[[/${MCP_DATA_FENCE} `);
    expect(seenHeaders.length).toBeGreaterThan(0);
    const activeToken = [...standIn.access][0];
    expect(activeToken).toBeTruthy();
    for (const hdr of seenHeaders) {
      expect(hdr.auth).toBe(`Bearer ${activeToken}`);
      expect(hdr.quotaProject).toBe(quotaProject);
    }

    // Verify redact() masks the in-memory access token.
    expect(world.binding.redact(`leaked ${activeToken} here`)).toBe(`leaked ${REDACTED} here`);

    // Verify sidecar reloads cleanly from disk.
    expect(new McpGoogleAuthStore(root).read()).toEqual([
      {
        id: "mcp-bigquery",
        mode: "google-oauth",
        scopes,
        quotaProject,
      },
    ]);

    // Advance clock past access token expiry: Secrets-backed renewal runs via mcp-sign-in broker with no cards.
    clock += 3600 * 1000;
    seenHeaders.length = 0;
    const renewedAnswer = await world.service.call(
      task,
      "BigQuery",
      "list_notes",
      {},
      "List notes after token expiry.",
    );
    expect(renewedAnswer.refused).toBeUndefined();
    expect(standIn.renewals).toHaveLength(1);
    expect(secrets.cards).toEqual([]);
    expect(seenHeaders.some((hdr) => hdr.quotaProject === quotaProject)).toBe(true);

    // Removing the server cleans up mcp-google-auth.json and Secrets.
    await world.service.remove("mcp-bigquery");
    expect(existsSync(googleAuthPath)).toBe(false);
    expect(await secrets.entries()).toEqual([]);
  });

  it("proactively signs in when own-app credentials are provided even if unauthenticated initialize returns HTTP 200", async () => {
    const port = await claimedPort();
    const root = scratchDir("mcp-proactive-own-app-");
    const secrets = integrationKeys();
    const authHeaders: (string | undefined)[] = [];

    // Unauthenticated initialize returns HTTP 200, while /.well-known/oauth-protected-resource is served by standIn.
    const standIn = await serveSignIn(
      (guard) =>
        serveNotesHttp("modern", undefined, (request: IncomingMessage, reply: ServerResponse) => {
          if (request.url?.startsWith("/.well-known/")) return guard(request, reply);
          if (request.method === "POST") authHeaders.push(request.headers.authorization);
          return false;
        }),
      {
        register: false,
        clientAuth: "client_secret_post",
        noResource: true,
        ownApp: {
          id: APP_ID,
          redirect: mcpOwnAppReturn(port),
          secret: APP_SECRET,
        },
      },
    );
    closing.push(() => standIn.close());

    const pages: string[] = [];
    let browsed: Promise<string> | undefined;
    const world = createServiceWorld({
      root,
      secrets,
      ownAppPort: port,
      open: async (page) => {
        pages.push(page);
        browsed = standIn.browse(page);
      },
    });

    await world.service.add(
      "mcp",
      { name: "Analytics", runs: standIn.url },
      true,
      undefined,
      { clientId: APP_ID, clientSecret: APP_SECRET },
    );
    await browsed;

    // Even though unauthenticated initialize returned 200, browser sign-in ran proactively.
    expect(pages).toHaveLength(1);
    const activeToken = [...standIn.access][0];
    expect(authHeaders.some((hdr) => hdr === `Bearer ${activeToken}`)).toBe(true);
  });

  it("refuses proactive google-oauth without a sign-in handle and rejects invalid quotaProject", async () => {
    const root = scratchDir("mcp-google-oauth-invalid-");
    const secrets = integrationKeys();
    const notes = await serveNotesHttp("modern");
    closing.push(() => notes.close());
    const world = createServiceWorld({ root, secrets });

    await expect(
      world.service.add(
        "mcp",
        {
          name: "BigQuery",
          runs: notes.url,
          googleAuth: { mode: "google-oauth", quotaProject: "example-project-1" },
        },
        false,
      ),
    ).rejects.toThrow("asks for a sign-in");
    expect(existsSync(join(root, "mcp-google-auth.json"))).toBe(false);

    await expect(
      world.service.add(
        "mcp",
        {
          name: "BadHeader",
          runs: notes.url,
          googleAuth: { mode: "google-oauth", quotaProject: "bad\r\nX-Injected: 1" },
        },
        true,
      ),
    ).rejects.toThrow();
    expect(existsSync(join(root, "mcp-google-auth.json"))).toBe(false);
  });
});

describe("Cloud Run OIDC ID token auth for remote MCP servers (INA-4 / SCR-84)", () => {
  it("mints and caches OIDC ID tokens for 45 minutes, retries on 401, redacts tokens, and fences answers", async () => {
    const root = scratchDir("mcp-gcloud-oidc-");
    const secrets = integrationKeys();
    let clock = Date.UTC(2026, 10, 2, 9, 0, 0);
    let mintCount = 0;
    let validToken = "";
    const mintedTokens: string[] = [];
    const seenHeaders: { auth?: string; quotaProject?: string }[] = [];

    const notes = await serveNotesHttp(
      "modern",
      undefined,
      (request: IncomingMessage, reply: ServerResponse) => {
        const auth = request.headers.authorization;
        seenHeaders.push({
          auth,
          quotaProject:
            typeof request.headers["x-goog-user-project"] === "string"
              ? request.headers["x-goog-user-project"]
              : undefined,
        });
        if (auth !== `Bearer ${validToken}`) {
          reply.writeHead(401, { "content-type": "application/json" });
          reply.end(JSON.stringify({ error: "unauthorized" }));
          return true;
        }
        return false;
      },
    );
    closing.push(() => notes.close());

    const world = createServiceWorld({
      root,
      secrets,
      now: () => clock,
      mintIdToken: async ({ audience }) => {
        mintCount += 1;
        validToken = `eyJhbGciOiJSUzI1NiJ9.oidc-token-${mintCount}-${audience ?? "default"}.sig`;
        mintedTokens.push(validToken);
        return validToken;
      },
    });

    const quotaProject = "example-cloud-run-proj";
    const { id } = await world.service.add("mcp", {
      name: "CloudRunMcp",
      runs: notes.url,
      googleAuth: {
        mode: "gcloud-id-token",
        quotaProject,
      },
    });
    expect(id).toBe("mcp-cloudrunmcp");
    expect(mintCount).toBe(1);

    // Sidecar persisted; mcp.json stays clean.
    const googleAuthPath = join(root, "mcp-google-auth.json");
    expect(JSON.parse(readFileSync(googleAuthPath, "utf8"))).toEqual({
      servers: [{ id: "mcp-cloudrunmcp", mode: "gcloud-id-token", quotaProject }],
    });
    expect(readFileSync(join(root, "mcp.json"), "utf8")).not.toContain("gcloud-id-token");

    // Repeated calls within 45 minutes reuse the cached OIDC token.
    allowIntegrationReads(world.service);
    const first = await world.service.call(
      task,
      "CloudRunMcp",
      "list_notes",
      {},
      "List notes with cached OIDC token.",
    );
    expect(first.refused).toBeUndefined();
    expect(first.text).toContain(`[[${MCP_DATA_FENCE} `);
    expect(mintCount).toBe(1);
    expect(seenHeaders.some((hdr) => hdr.quotaProject === quotaProject)).toBe(true);

    // Advance 44 minutes: still cached.
    clock += 44 * 60_000;
    const second = await world.service.call(
      task,
      "CloudRunMcp",
      "list_notes",
      {},
      "List notes before 45m expiry.",
    );
    expect(second.refused).toBeUndefined();
    expect(mintCount).toBe(1);

    // Advance past 45 minutes: re-mints automatically.
    clock += OIDC_TOKEN_TTL_MS;
    const third = await world.service.call(
      task,
      "CloudRunMcp",
      "list_notes",
      {},
      "List notes after 45m expiry.",
    );
    expect(third.refused).toBeUndefined();
    expect(mintCount).toBe(2);

    // Server revokes the cached token (returns 401): onUnauthorized invalidates and re-mints.
    validToken = "revoked-by-server";
    const fourth = await world.service.call(
      task,
      "CloudRunMcp",
      "list_notes",
      {},
      "List notes after 401 invalidation.",
    );
    expect(fourth.refused).toBeUndefined();
    expect(mintCount).toBe(3);

    // Every minted token (current and earlier) is redacted by redact().
    for (const token of mintedTokens) {
      expect(world.binding.redact(`Bearer ${token}`)).toBe(`Bearer ${REDACTED}`);
    }

    // Check now invalidates the cache and re-mints.
    await world.service.check("mcp-cloudrunmcp");
    expect(mintCount).toBe(4);

    // Remove cleans up the sidecar file.
    await world.service.remove("mcp-cloudrunmcp");
    expect(existsSync(googleAuthPath)).toBe(false);
  });

  it("marks the server unavailable and surfaces a clear error when OIDC minting fails", async () => {
    const root = scratchDir("mcp-gcloud-fail-");
    const secrets = integrationKeys();
    const notes = await serveNotesHttp("modern");
    closing.push(() => notes.close());

    const world = createServiceWorld({
      root,
      secrets,
      mintIdToken: async () => {
        throw new Error(
          "Could not mint a Google Cloud identity token with gcloud. Check that you are signed in with gcloud auth login.",
        );
      },
    });

    await expect(
      world.service.add("mcp", {
        name: "BrokenCloudRun",
        runs: notes.url,
        googleAuth: { mode: "gcloud-id-token" },
      }),
    ).rejects.toThrow("Could not mint a Google Cloud identity token with gcloud");
    expect(existsSync(join(root, "mcp-google-auth.json"))).toBe(false);
  });

  it("runs gcloud auth print-identity-token without --audiences by default and passes --audiences when set", async () => {
    const binDir = scratchDir("fake-gcloud-bin-");
    const gcloudPath = join(binDir, "gcloud");
    writeFileSync(
      gcloudPath,
      [
        "#!/usr/bin/env sh",
        'if [ "$1" = "auth" ] && [ "$2" = "print-identity-token" ]; then',
        '  if [ -n "$3" ]; then',
        '    echo "eyJ.aud-$3.sig"',
        "  else",
        '    echo "eyJ.default-user-token.sig"',
        "  fi",
        "  exit 0",
        "fi",
        'echo "unexpected args: $*" >&2',
        "exit 1",
      ].join("\n"),
      "utf8",
    );
    chmodSync(gcloudPath, 0o755);

    const env = { ...hostEnv(), PATH: `${binDir}:${hostEnv().PATH ?? ""}` };
    const defaultToken = await mintGcloudIdToken({ env });
    expect(defaultToken).toBe("eyJ.default-user-token.sig");

    const audienceToken = await mintGcloudIdToken({
      audience: "https://service.example.run.app",
      env,
    });
    expect(audienceToken).toBe("eyJ.aud---audiences=https://service.example.run.app.sig");

    // Missing gcloud on PATH returns a clear error.
    await expect(
      mintGcloudIdToken({ env: { ...hostEnv(), PATH: scratchDir("empty-path-") } }),
    ).rejects.toThrow("Google Cloud CLI (gcloud) could not be found");
  });
});
