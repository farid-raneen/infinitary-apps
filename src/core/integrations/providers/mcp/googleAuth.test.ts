import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { mcpOwnAppReturn } from "@shared/integrations";
import { afterEach, describe, expect, it } from "vitest";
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
import { syncAgentRegistryServers } from "./agentRegistrySync";
import {
  GcloudIdTokenCache,
  gcloudAudienceSchema,
  gcloudSpawnSpec,
  OIDC_TOKEN_TTL_MS,
} from "./googleAuth";
import {
  MCP_DATA_FENCE,
  mcpIntegration,
  SHARED_GOOGLE_APP_LABEL,
  SHARED_GOOGLE_SIGN_IN_LABEL,
} from "./mcpIntegration";
import { McpGoogleAuthStore, McpSignInStore } from "./store";

/**
 * Unit and stand-in HTTP tests for Google OAuth (per-user 3LO +
 * x-goog-user-project + proactive sign-in when initialize returns HTTP 200)
 * and Cloud Run OIDC ID token auth (45-minute in-memory cache + token
 * redaction) on remote MCP servers, with Secrets-backed brokering and
 * `mcp-data` fencing (docs/integrations.md, "Google OAuth and Cloud Run OIDC").
 */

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
  mintIdToken?: (opts: {
    audience?: string;
    impersonateServiceAccount?: string;
    env: NodeJS.ProcessEnv;
  }) => Promise<string>;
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

describe("Google OAuth for remote MCP servers", () => {
  it("signs in proactively with offline/consent, no RFC 8707 resource, x-goog-user-project, Secrets renewal, and mcp-data fencing", async () => {
    const port = await claimedPort();
    const root = scratchDir("mcp-google-oauth-");
    const secrets = integrationKeys();
    const seenHeaders: { auth?: string; quotaProject?: string }[] = [];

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
    const googleOAuthMetadata = {
      issuer: standIn.issuer,
      authorization_endpoint: `${standIn.issuer}/authorize`,
      token_endpoint: `${standIn.issuer}/token`,
      revocation_endpoint: `${standIn.issuer}/revoke`,
      response_types_supported: ["code"],
      token_endpoint_auth_methods_supported: ["client_secret_post"],
      code_challenge_methods_supported: ["S256"],
    };
    const world = createServiceWorld({
      root,
      secrets,
      ownAppPort: port,
      now: () => clock,
      open: async (page) => {
        pages.push(page);
        browsed = standIn.browse(page);
      },
      googleOAuthMetadata,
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

    expect(pages).toHaveLength(1);
    const authUrl = new URL(pages[0] ?? "");
    expect(authUrl.searchParams.get("access_type")).toBe("offline");
    expect(authUrl.searchParams.get("prompt")).toBe("consent");
    expect(authUrl.searchParams.get("scope")).toBe(scopes.join(" "));
    expect(authUrl.searchParams.get("resource")).toBeNull();

    const mcpJson = readFileSync(join(root, "mcp.json"), "utf8");
    const googleAuthPath = join(root, "mcp-google-auth.json");
    const googleAuthJson = readFileSync(googleAuthPath, "utf8");
    expect(mcpJson).not.toContain("googleAuth");
    expect(mcpJson).not.toContain(APP_SECRET);
    expect(googleAuthJson).not.toContain(APP_SECRET);
    expect(statSync(googleAuthPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(googleAuthJson)).toEqual({
      servers: [{ id: "mcp-bigquery", mode: "google-oauth", scopes, quotaProject }],
    });

    const entries = await secrets.entries();
    expect(entries.map((entry) => entry.label).sort()).toEqual([
      "BigQuery sign-in",
      "BigQuery sign-in app",
    ]);
    expect(entries.every((entry) => !entry.discoverable)).toBe(true);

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
    const activeToken = [...standIn.access][0];
    expect(activeToken).toBeTruthy();
    for (const hdr of seenHeaders) {
      expect(hdr.auth).toBe(`Bearer ${activeToken}`);
      expect(hdr.quotaProject).toBe(quotaProject);
    }
    expect(world.binding.redact?.(`leaked ${activeToken} here`)).toBe(`leaked ${REDACTED} here`);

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

    // Sign in again skips calling Google's revocation endpoint so the replacement grant is not revoked.
    await world.service.signInAgain("mcp-bigquery");
    await browsed;
    expect(standIn.revoked).toEqual([]);

    // Adding a second server sharing the same Google clientId: removing the first skips /revoke so the second stays signed in.
    await world.service.add(
      "mcp",
      {
        name: "Merchant",
        runs: standIn.url,
        googleAuth: { mode: "google-oauth", scopes, quotaProject },
      },
      true,
      undefined,
      { clientId: APP_ID, clientSecret: APP_SECRET },
    );
    await browsed;
    await world.service.remove("mcp-bigquery");
    expect(standIn.revoked).toEqual([]);
    allowIntegrationReads(world.service);
    expect(
      (
        await world.service.call(
          task,
          "Merchant",
          "list_notes",
          {},
          "Verify sibling stays signed in.",
        )
      ).refused,
    ).toBeUndefined();

    // Removing the last server using that clientId revokes and cleans up mcp-google-auth.json and Secrets.
    await world.service.remove("mcp-merchant");
    expect(standIn.revoked.length).toBeGreaterThan(0);
    expect(existsSync(googleAuthPath)).toBe(false);
    expect(await secrets.entries()).toEqual([]);
  });

  it("proactively signs in when own-app credentials are provided even if unauthenticated initialize returns HTTP 200", async () => {
    const port = await claimedPort();
    const root = scratchDir("mcp-proactive-own-app-");
    const secrets = integrationKeys();
    const authHeaders: (string | undefined)[] = [];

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

    await world.service.add("mcp", { name: "Analytics", runs: standIn.url }, true, undefined, {
      clientId: APP_ID,
      clientSecret: APP_SECRET,
    });
    await browsed;

    expect(pages).toHaveLength(1);
    const activeToken = [...standIn.access][0];
    expect(authHeaders.some((hdr) => hdr === `Bearer ${activeToken}`)).toBe(true);
  });

  it("refuses non-Google discovery metadata when google-oauth mode is requested without a test override", async () => {
    const port = await claimedPort();
    const root = scratchDir("mcp-google-non-google-discovery-");
    const secrets = integrationKeys();

    const standIn = await serveSignIn(
      (guard) =>
        serveNotesHttp("modern", undefined, (request: IncomingMessage, reply: ServerResponse) => {
          if (request.url?.startsWith("/.well-known/")) return guard(request, reply);
          return false;
        }),
      {
        register: false,
        clientAuth: "client_secret_post",
        ownApp: { id: APP_ID, redirect: mcpOwnAppReturn(port), secret: APP_SECRET },
      },
    );
    closing.push(() => standIn.close());

    const pages: string[] = [];
    const world = createServiceWorld({
      root,
      secrets,
      ownAppPort: port,
      open: async (page) => {
        pages.push(page);
      },
    });

    await expect(
      world.service.add(
        "mcp",
        { name: "Untrusted", runs: standIn.url, googleAuth: { mode: "google-oauth" } },
        true,
        undefined,
        { clientId: APP_ID, clientSecret: APP_SECRET },
      ),
    ).rejects.toThrow("non-Google sign-in");
    expect(pages).toEqual([]);
    expect(existsSync(join(root, "mcp-google-auth.json"))).toBe(false);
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

  it("consolidates Agent Registry google-oauth sync into one combined-scope prompt, one shared Secrets pair, coalesced renewal by signIn.key, and safe removal via stillNamed", async () => {
    const port = await claimedPort();
    const root = scratchDir("mcp-google-batch-sync-");
    const secrets = integrationKeys();

    const standIn = await serveSignIn(() => serveNotesHttp("modern"), {
      register: false,
      rotate: true,
      clientAuth: "client_secret_post",
      noResource: true,
      ownApp: {
        id: APP_ID,
        redirect: mcpOwnAppReturn(port),
        secret: APP_SECRET,
      },
    });
    closing.push(() => standIn.close());

    // Second distinct MCP HTTP server validating bearer tokens issued by the same Google OAuth stand-in.
    const secondServer = await serveNotesHttp(
      "modern",
      undefined,
      (request: IncomingMessage, reply: ServerResponse) => {
        const auth = request.headers.authorization;
        const token = auth?.startsWith("Bearer ") ? auth.slice(7) : "";
        if (!standIn.access.has(token)) {
          reply.writeHead(401, { "content-type": "application/json" });
          reply.end(JSON.stringify({ error: "unauthorized" }));
          return true;
        }
        return false;
      },
    );
    closing.push(() => secondServer.close());

    const pages: string[] = [];
    let browsed: Promise<string> | undefined;
    let clock = Date.UTC(2026, 10, 2, 9, 0, 0);
    const googleOAuthMetadata = {
      issuer: standIn.issuer,
      authorization_endpoint: `${standIn.issuer}/authorize`,
      token_endpoint: `${standIn.issuer}/token`,
      revocation_endpoint: `${standIn.issuer}/revoke`,
      response_types_supported: ["code"],
      token_endpoint_auth_methods_supported: ["client_secret_post"],
      code_challenge_methods_supported: ["S256"],
    };
    const world = createServiceWorld({
      root,
      secrets,
      ownAppPort: port,
      now: () => clock,
      open: async (page) => {
        pages.push(page);
        browsed = standIn.browse(page);
      },
      googleOAuthMetadata,
    });

    const syncResult = await syncAgentRegistryServers(
      {
        servers: [
          {
            name: "BigQuery MCP",
            runs: standIn.url,
            authMode: "google-oauth",
            scopes: ["openid", "email", "https://www.googleapis.com/auth/bigquery"],
            quotaProject: "example-proj-1",
          },
          {
            name: "Analytics MCP",
            runs: secondServer.url,
            authMode: "google-oauth",
            scopes: ["openid", "https://www.googleapis.com/auth/analytics.readonly"],
            quotaProject: "example-proj-1",
          },
        ],
        signIn: true,
        app: { clientId: APP_ID, clientSecret: APP_SECRET },
      },
      world.service,
    );
    await browsed;

    expect(syncResult.failed).toEqual([]);
    expect(syncResult.added.map((entry) => entry.name)).toEqual(["BigQuery MCP", "Analytics MCP"]);

    // One combined-scope OAuth prompt with deduplicated union of scopes and no RFC 8707 resource.
    expect(pages).toHaveLength(1);
    const authUrl = new URL(pages[0] ?? "");
    expect(authUrl.searchParams.get("scope")).toBe(
      "openid email https://www.googleapis.com/auth/bigquery https://www.googleapis.com/auth/analytics.readonly",
    );
    expect(authUrl.searchParams.get("access_type")).toBe("offline");
    expect(authUrl.searchParams.get("prompt")).toBe("consent");
    expect(authUrl.searchParams.get("resource")).toBeNull();

    // Exactly two shared Secrets entries (not 2N = 4).
    const initialEntries = await secrets.entries();
    expect(initialEntries.map((entry) => entry.label).sort()).toEqual([
      SHARED_GOOGLE_SIGN_IN_LABEL,
      SHARED_GOOGLE_APP_LABEL,
    ]);

    // Both saved sign-ins reference the exact same shared key and clientKey.
    const savedSignIns = new McpSignInStore(root).read() ?? [];
    expect(savedSignIns).toHaveLength(2);
    expect(savedSignIns[0]?.key).toBeTruthy();
    expect(savedSignIns[0]?.clientKey).toBeTruthy();
    expect(savedSignIns[0]?.key).toBe(savedSignIns[1]?.key);
    expect(savedSignIns[0]?.clientKey).toBe(savedSignIns[1]?.clientKey);

    allowIntegrationReads(world.service);
    const [firstAnswer, secondAnswer] = await Promise.all([
      world.service.call(task, "BigQuery MCP", "list_notes", {}, "Read notes from BigQuery."),
      world.service.call(task, "Analytics MCP", "list_notes", {}, "Read notes from Analytics."),
    ]);
    expect(firstAnswer.refused).toBeUndefined();
    expect(secondAnswer.refused).toBeUndefined();

    // Expire the access token and trigger concurrent calls on both servers: renewal must coalesce by signIn.key.
    clock += 3600 * 1000;
    const [renewedFirst, renewedSecond] = await Promise.all([
      world.service.call(task, "BigQuery MCP", "list_notes", {}, "Renew concurrently 1."),
      world.service.call(task, "Analytics MCP", "list_notes", {}, "Renew concurrently 2."),
    ]);
    expect(renewedFirst.refused).toBeUndefined();
    expect(renewedSecond.refused).toBeUndefined();
    expect(standIn.renewals).toHaveLength(1);
    expect((await secrets.entries()).map((entry) => entry.label).sort()).toEqual([
      SHARED_GOOGLE_SIGN_IN_LABEL,
      SHARED_GOOGLE_APP_LABEL,
    ]);

    // Removing the first server keeps both shared Secrets entries via stillNamed(ref) and skips /revoke.
    await world.service.remove("mcp-bigquery-mcp");
    expect(standIn.revoked).toEqual([]);
    expect((await secrets.entries()).map((entry) => entry.label).sort()).toEqual([
      SHARED_GOOGLE_SIGN_IN_LABEL,
      SHARED_GOOGLE_APP_LABEL,
    ]);
    const siblingAfterRemove = await world.service.call(
      task,
      "Analytics MCP",
      "list_notes",
      {},
      "Verify sibling still works after first server removed.",
    );
    expect(siblingAfterRemove.refused).toBeUndefined();

    // Removing the last server revokes the grant and removes both shared Secrets entries.
    await world.service.remove("mcp-analytics-mcp");
    expect(standIn.revoked.length).toBeGreaterThan(0);
    expect(await secrets.entries()).toEqual([]);
  });

  it("allocates a fresh clientKey on a later sync with a different clientSecret without clobbering earlier servers' clientKey", async () => {
    const port1 = await claimedPort();
    const port2 = await claimedPort();
    const root = scratchDir("mcp-google-no-clobber-");
    const secrets = integrationKeys();
    const SECRET_ONE = "google-client-secret-first-batch";
    const SECRET_TWO = "google-client-secret-second-batch";

    const standIn1 = await serveSignIn(() => serveNotesHttp("modern"), {
      register: false,
      clientAuth: "client_secret_post",
      noResource: true,
      ownApp: { id: APP_ID, redirect: mcpOwnAppReturn(port1), secret: SECRET_ONE },
    });
    const standIn2 = await serveSignIn(() => serveNotesHttp("modern"), {
      register: false,
      clientAuth: "client_secret_post",
      noResource: true,
      ownApp: { id: APP_ID, redirect: mcpOwnAppReturn(port2), secret: SECRET_TWO },
    });
    closing.push(
      () => standIn1.close(),
      () => standIn2.close(),
    );

    let clock = Date.UTC(2026, 10, 2, 9, 0, 0);
    let browsed1: Promise<string> | undefined;
    const world1 = createServiceWorld({
      root,
      secrets,
      ownAppPort: port1,
      now: () => clock,
      open: async (page) => {
        browsed1 = standIn1.browse(page);
      },
      googleOAuthMetadata: {
        issuer: standIn1.issuer,
        authorization_endpoint: `${standIn1.issuer}/authorize`,
        token_endpoint: `${standIn1.issuer}/token`,
        revocation_endpoint: `${standIn1.issuer}/revoke`,
        response_types_supported: ["code"],
        token_endpoint_auth_methods_supported: ["client_secret_post"],
        code_challenge_methods_supported: ["S256"],
      },
    });

    const batch1 = await syncAgentRegistryServers(
      {
        servers: [
          {
            name: "Batch One MCP",
            runs: standIn1.url,
            authMode: "google-oauth",
            scopes: ["openid"],
          },
        ],
        signIn: true,
        app: { clientId: APP_ID, clientSecret: SECRET_ONE },
      },
      world1.service,
    );
    await browsed1;
    expect(batch1.failed).toEqual([]);
    await world1.service.dispose();

    // Second sync with the SAME clientId but a DIFFERENT clientSecret on the same Secrets store.
    let browsed2: Promise<string> | undefined;
    const world2 = createServiceWorld({
      root,
      secrets,
      ownAppPort: port2,
      now: () => clock,
      open: async (page) => {
        browsed2 = standIn2.browse(page);
      },
      googleOAuthMetadata: {
        issuer: standIn2.issuer,
        authorization_endpoint: `${standIn2.issuer}/authorize`,
        token_endpoint: `${standIn2.issuer}/token`,
        revocation_endpoint: `${standIn2.issuer}/revoke`,
        response_types_supported: ["code"],
        token_endpoint_auth_methods_supported: ["client_secret_post"],
        code_challenge_methods_supported: ["S256"],
      },
    });

    const batch2 = await syncAgentRegistryServers(
      {
        servers: [
          {
            name: "Batch Two MCP",
            runs: standIn2.url,
            authMode: "google-oauth",
            scopes: ["openid"],
          },
        ],
        signIn: true,
        app: { clientId: APP_ID, clientSecret: SECRET_TWO },
      },
      world2.service,
    );
    await browsed2;
    expect(batch2.failed).toEqual([]);

    const saved = new McpSignInStore(root).read() ?? [];
    const firstRecord = saved.find((entry) => entry.id === "mcp-batch-one-mcp");
    const secondRecord = saved.find((entry) => entry.id === "mcp-batch-two-mcp");
    expect(firstRecord?.clientKey).toBeTruthy();
    expect(secondRecord?.clientKey).toBeTruthy();
    expect(firstRecord?.clientKey).not.toBe(secondRecord?.clientKey);

    // Renewing Batch One against standIn1 (which only accepts SECRET_ONE) proves SECRET_ONE was not clobbered.
    allowIntegrationReads(world2.service);
    clock += 3600 * 1000;
    const renewedOne = await world2.service.call(
      task,
      "Batch One MCP",
      "list_notes",
      {},
      "Renew batch one with original secret.",
    );
    expect(renewedOne.refused).toBeUndefined();
    expect(standIn1.renewals).toHaveLength(1);
  });

  it("preserves shared Secrets when one server in a batch fails to connect, and cleans them up if all fail", async () => {
    const port = await claimedPort();
    const root = scratchDir("mcp-google-batch-partial-fail-");
    const secrets = integrationKeys();

    const standIn = await serveSignIn(() => serveNotesHttp("modern"), {
      register: false,
      clientAuth: "client_secret_post",
      noResource: true,
      ownApp: { id: APP_ID, redirect: mcpOwnAppReturn(port), secret: APP_SECRET },
    });
    closing.push(() => standIn.close());

    const refusingServer = await serveNotesHttp(
      "modern",
      undefined,
      (_request: IncomingMessage, reply: ServerResponse) => {
        reply.writeHead(401, { "content-type": "application/json" });
        reply.end(JSON.stringify({ error: "unauthorized" }));
        return true;
      },
    );
    closing.push(() => refusingServer.close());

    let browsed: Promise<string> | undefined;
    const world = createServiceWorld({
      root,
      secrets,
      ownAppPort: port,
      open: async (page) => {
        browsed = standIn.browse(page);
      },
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

    // Server 1 fails first, Server 2 succeeds: shared Secrets and grant must remain intact for Server 2.
    const partial = await syncAgentRegistryServers(
      {
        servers: [
          {
            name: "Refusing MCP",
            runs: refusingServer.url,
            authMode: "google-oauth",
            scopes: ["openid"],
          },
          {
            name: "Working MCP",
            runs: standIn.url,
            authMode: "google-oauth",
            scopes: ["email"],
          },
        ],
        signIn: true,
        app: { clientId: APP_ID, clientSecret: APP_SECRET },
      },
      world.service,
    );
    await browsed;
    expect(partial.failed.map((entry) => entry.name)).toEqual(["Refusing MCP"]);
    expect(partial.added.map((entry) => entry.name)).toEqual(["Working MCP"]);
    expect(standIn.revoked).toEqual([]);
    expect(await secrets.entries()).toHaveLength(2);

    // Clean up Working MCP, then run a batch where ALL servers fail: Secrets must not leak.
    await world.service.remove("mcp-working-mcp");
    expect(await secrets.entries()).toEqual([]);

    const allFail = await syncAgentRegistryServers(
      {
        servers: [
          {
            name: "Refusing Only",
            runs: refusingServer.url,
            authMode: "google-oauth",
            scopes: ["openid"],
          },
        ],
        signIn: true,
        app: { clientId: APP_ID, clientSecret: APP_SECRET },
      },
      world.service,
    );
    await browsed;
    expect(allFail.added).toEqual([]);
    expect(allFail.failed.map((entry) => entry.name)).toEqual(["Refusing Only"]);
    expect(await secrets.entries()).toEqual([]);
  });
});

describe("Cloud Run OIDC ID token auth for remote MCP servers", () => {
  it("mints and caches OIDC ID tokens for 45 minutes, retries on 401, redacts tokens including tool echoes, reloads from disk, and fences answers", async () => {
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

    const mintIdToken = async ({ audience }: { audience?: string }) => {
      mintCount += 1;
      validToken = `eyJhbGciOiJSUzI1NiJ9.oidc-token-${mintCount}-${audience ?? "default"}.sig`;
      mintedTokens.push(validToken);
      return validToken;
    };

    const world = createServiceWorld({ root, secrets, now: () => clock, mintIdToken });

    const quotaProject = "example-cloud-run-proj";
    const { id } = await world.service.add("mcp", {
      name: "CloudRunMcp",
      runs: notes.url,
      googleAuth: { mode: "gcloud-id-token", quotaProject },
    });
    expect(id).toBe("mcp-cloudrunmcp");
    expect(mintCount).toBe(1);

    const googleAuthPath = join(root, "mcp-google-auth.json");
    expect(JSON.parse(readFileSync(googleAuthPath, "utf8"))).toEqual({
      servers: [{ id: "mcp-cloudrunmcp", mode: "gcloud-id-token", quotaProject }],
    });
    expect(readFileSync(join(root, "mcp.json"), "utf8")).not.toContain("gcloud-id-token");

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

    // Tool output echoing a minted token is redacted by IntegrationsService.call().
    const activeToken = validToken;
    notes.addNote(`leaked ${activeToken}`);
    const readBack = await world.service.call(
      task,
      "CloudRunMcp",
      "list_notes",
      {},
      "Read notes including echoed token.",
    );
    expect(readBack.text).toContain(`leaked ${REDACTED}`);
    expect(readBack.text).not.toContain(activeToken);

    for (const token of mintedTokens) {
      expect(world.binding.redact?.(`Bearer ${token}`)).toBe(`Bearer ${REDACTED}`);
    }

    // Check now invalidates the cache and re-mints.
    await world.service.check("mcp-cloudrunmcp");
    expect(mintCount).toBe(4);

    // Reload a fresh mcpIntegration service from disk and verify persisted gcloud-id-token + quotaProject work.
    await world.service.dispose();
    const reloaded = createServiceWorld({
      root,
      secrets: integrationKeys(),
      now: () => clock,
      mintIdToken,
    });
    allowIntegrationReads(reloaded.service);
    seenHeaders.length = 0;
    const afterReload = await reloaded.service.call(
      task,
      "CloudRunMcp",
      "list_notes",
      {},
      "List notes after full service reload.",
    );
    expect(afterReload.refused).toBeUndefined();
    expect(mintCount).toBe(5);
    expect(seenHeaders.some((hdr) => hdr.quotaProject === quotaProject)).toBe(true);

    await reloaded.service.remove("mcp-cloudrunmcp");
    expect(existsSync(googleAuthPath)).toBe(false);
  });

  it("marks an existing gcloud-id-token server unavailable on mint failure and on 403 refusal", async () => {
    const root = scratchDir("mcp-gcloud-fail-");
    const secrets = integrationKeys();
    let clock = Date.UTC(2026, 10, 2, 9, 0, 0);
    let failMint = false;
    let return403 = false;

    const notes = await serveNotesHttp(
      "modern",
      undefined,
      (_request: IncomingMessage, reply: ServerResponse) => {
        if (return403) {
          reply.writeHead(403, { "content-type": "application/json" });
          reply.end(JSON.stringify({ error: "forbidden" }));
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
      mintIdToken: async () => {
        if (failMint) throw new Error("Could not mint a Google Cloud identity token with gcloud.");
        return "eyJ.valid-token.sig";
      },
    });

    await world.service.add("mcp", {
      name: "CloudRunMcp",
      runs: notes.url,
      googleAuth: { mode: "gcloud-id-token" },
    });
    allowIntegrationReads(world.service);

    // 403 from Cloud Run IAM marks health unavailable and returns a clear refusal (not IntegrationOutcomeUnknown).
    return403 = true;
    const forbidden = await world.service.call(
      task,
      "CloudRunMcp",
      "list_notes",
      {},
      "Call server returning 403.",
    );
    expect(forbidden.refused).toBe("refused");
    expect(forbidden.text).toContain("refused the Google Cloud identity token");
    expect(
      world.service.view().integrations.find((row) => row.id === "mcp-cloudrunmcp")?.health,
    ).toBe("unavailable");

    // Restore health to "ok" before testing mint failure so the transition is falsifiable.
    return403 = false;
    await world.service.check("mcp-cloudrunmcp");
    expect(
      world.service.view().integrations.find((row) => row.id === "mcp-cloudrunmcp")?.health,
    ).toBe("ok");

    // Subsequent mint failure after expiry transitions health from ok to unavailable.
    failMint = true;
    clock += OIDC_TOKEN_TTL_MS + 1000;
    const mintFailed = await world.service.call(
      task,
      "CloudRunMcp",
      "list_notes",
      {},
      "Call server when mint fails.",
    );
    expect(mintFailed.refused).toBe("refused");
    expect(mintFailed.text).toContain("Could not mint a Google Cloud identity token with gcloud");
    expect(
      world.service.view().integrations.find((row) => row.id === "mcp-cloudrunmcp")?.health,
    ).toBe("unavailable");
  });

  it("rejects unsafe audience URLs and builds safe outer-quoted Windows cmd.exe invocations", () => {
    expect(gcloudAudienceSchema.safeParse("https://service.example.run.app").success).toBe(true);
    for (const bad of [
      "http://service.example.run.app",
      "https://service.example.run.app/?a=1&calc",
      "https://service.example.run.app/%COMSPEC%",
      "https://service.example.run.app/^test",
      "https://service.example.run.app/!var!",
      'https://service.example.run.app/"quoted"',
    ]) {
      expect(gcloudAudienceSchema.safeParse(bad).success, bad).toBe(false);
    }

    const winPath = "C:\\Program Files (x86)\\Google\\Cloud SDK\\google-cloud-sdk\\bin\\gcloud.cmd";
    const winSpec = gcloudSpawnSpec(
      winPath,
      "https://service.example.run.app",
      { COMSPEC: "C:\\Windows\\System32\\cmd.exe" },
      "win32",
    );
    expect(winSpec).toEqual({
      file: "C:\\Windows\\System32\\cmd.exe",
      args: [
        "/d",
        "/s",
        "/c",
        `""${winPath}" auth print-identity-token --audiences=https://service.example.run.app"`,
      ],
      windowsVerbatimArguments: true,
    });

    const posixSpec = gcloudSpawnSpec("/usr/bin/gcloud", undefined, {}, "linux");
    expect(posixSpec).toEqual({
      file: "/usr/bin/gcloud",
      args: ["auth", "print-identity-token"],
      windowsVerbatimArguments: false,
    });

    expect(() => gcloudSpawnSpec("C:\\evil&calc\\gcloud.cmd", undefined, {}, "win32")).toThrow(
      "unsupported characters",
    );

    const winImpersonateSpec = gcloudSpawnSpec(
      winPath,
      "https://service.example.run.app",
      { COMSPEC: "C:\\Windows\\System32\\cmd.exe" },
      "win32",
      "invoker@example-project.iam.gserviceaccount.com",
    );
    expect(winImpersonateSpec).toEqual({
      file: "C:\\Windows\\System32\\cmd.exe",
      args: [
        "/d",
        "/s",
        "/c",
        `""${winPath}" auth print-identity-token --impersonate-service-account=invoker@example-project.iam.gserviceaccount.com --audiences=https://service.example.run.app"`,
      ],
      windowsVerbatimArguments: true,
    });

    expect(() =>
      gcloudSpawnSpec("/usr/bin/gcloud", undefined, {}, "linux", "bad&calc@example.com"),
    ).toThrow();
  });

  it("rejects own-app sign-in when revocation_endpoint points to a different host", async () => {
    const port = await claimedPort();
    const root = scratchDir("mcp-forged-revoke-");
    const secrets = integrationKeys();
    const pages: string[] = [];

    const standIn = await serveSignIn(
      (guard) =>
        serveNotesHttp("modern", undefined, (request: IncomingMessage, reply: ServerResponse) => {
          if (request.url?.startsWith("/.well-known/")) return guard(request, reply);
          return false;
        }),
      {
        register: false,
        clientAuth: "client_secret_post",
        endpoints: { revoke: "http://localhost:9/revoke" },
        ownApp: { id: APP_ID, redirect: mcpOwnAppReturn(port), secret: APP_SECRET },
      },
    );
    closing.push(() => standIn.close());

    const world = createServiceWorld({
      root,
      secrets,
      ownAppPort: port,
      open: async (page) => {
        pages.push(page);
      },
    });

    await expect(
      world.service.add("mcp", { name: "ForgedRevoke", runs: standIn.url }, true, undefined, {
        clientId: APP_ID,
        clientSecret: APP_SECRET,
      }),
    ).rejects.toThrow("localhost:9");
    expect(pages).toEqual([]);
  });

  it("does not cache a stale in-flight OIDC mint after invalidate() or forget()", async () => {
    let resolveFirst!: (value: string) => void;
    let calls = 0;
    const cache = new GcloudIdTokenCache({
      env: () => hostEnv(),
      now: () => 1_000,
      mint: () => {
        calls += 1;
        if (calls === 1)
          return new Promise<string>((resolve) => {
            resolveFirst = resolve;
          });
        return Promise.resolve("eyJ.fresh-token.sig");
      },
    });

    const firstPromise = cache.token("mcp-srv");
    cache.invalidate("mcp-srv");
    const fresh = await cache.token("mcp-srv");
    expect(fresh).toBe("eyJ.fresh-token.sig");

    // Late resolution of the invalidated first mint must not overwrite the fresh cached token.
    resolveFirst("eyJ.stale-token.sig");
    await firstPromise;
    expect(await cache.token("mcp-srv")).toBe("eyJ.fresh-token.sig");
    expect(calls).toBe(2);
  });

  it("preserves unknown future modes in mcp-google-auth.json across read and write", () => {
    const root = scratchDir("mcp-google-auth-forward-");
    const file = join(root, "mcp-google-auth.json");
    const futureEntry = { id: "mcp-future", mode: "workload-identity-v2", pool: "example-pool" };
    writeFileSync(
      file,
      JSON.stringify({
        servers: [{ id: "mcp-known", mode: "gcloud-id-token" }, futureEntry],
      }),
      "utf8",
    );

    const store = new McpGoogleAuthStore(root);
    const read = store.read();
    expect(read).toEqual([{ id: "mcp-known", mode: "gcloud-id-token" }]);

    store.write([{ id: "mcp-known", mode: "gcloud-id-token", quotaProject: "example-proj" }]);
    const saved = JSON.parse(readFileSync(file, "utf8")) as { servers: unknown[] };
    expect(saved.servers).toEqual([
      { id: "mcp-known", mode: "gcloud-id-token", quotaProject: "example-proj" },
      futureEntry,
    ]);
  });

  // Stated intent: INA-16 non-OAuth Cloud Run IAM MCP auth with SA impersonation and JWT aud mismatch diagnostics.
  it("passes impersonateServiceAccount and audience when configured and persists them in mcp-google-auth.json", async () => {
    const root = scratchDir("mcp-gcloud-impersonate-");
    const secrets = integrationKeys();
    const mintCalls: { audience?: string; impersonateServiceAccount?: string }[] = [];
    const expectedSa = "invoker@example-project.iam.gserviceaccount.com";
    const expectedAudience = "https://messaging-mcp.example.run.app";
    const saJwt = [
      Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url"),
      Buffer.from(JSON.stringify({ aud: expectedAudience, email: expectedSa })).toString(
        "base64url",
      ),
      "sig",
    ].join(".");

    const notes = await serveNotesHttp(
      "modern",
      undefined,
      (request: IncomingMessage, reply: ServerResponse) => {
        if (request.headers.authorization !== `Bearer ${saJwt}`) {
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
      mintIdToken: async (opts: {
        audience?: string;
        impersonateServiceAccount?: string;
        env: NodeJS.ProcessEnv;
      }) => {
        mintCalls.push({
          audience: opts.audience,
          impersonateServiceAccount: opts.impersonateServiceAccount,
        });
        return saJwt;
      },
    });

    const { id } = await world.service.add("mcp", {
      name: "ImpersonatedCloudRun",
      runs: notes.url,
      googleAuth: {
        mode: "gcloud-id-token",
        audience: expectedAudience,
        impersonateServiceAccount: expectedSa,
      },
    });

    expect(id).toBe("mcp-impersonatedcloudrun");
    expect(mintCalls).toEqual([
      { audience: expectedAudience, impersonateServiceAccount: expectedSa },
    ]);
    expect(JSON.parse(readFileSync(join(root, "mcp-google-auth.json"), "utf8"))).toEqual({
      servers: [
        {
          id: "mcp-impersonatedcloudrun",
          mode: "gcloud-id-token",
          audience: expectedAudience,
          impersonateServiceAccount: expectedSa,
        },
      ],
    });
  });

  // Stated intent: INA-16 diagnostic refusal when bare gcloud prints a non-CLOUDSDK OAuth client JWT.
  it("explains JWT aud mismatch when Cloud Run returns 401 for a non-CLOUDSDK user identity token", async () => {
    const root = scratchDir("mcp-gcloud-aud-mismatch-");
    const secrets = integrationKeys();
    const wrongClientId = "999999999999-customcli.apps.googleusercontent.com";
    const wrongAudJwt = [
      Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url"),
      Buffer.from(JSON.stringify({ aud: wrongClientId, azp: wrongClientId })).toString("base64url"),
      "sig",
    ].join(".");

    const notes = await serveNotesHttp(
      "modern",
      undefined,
      (_request: IncomingMessage, reply: ServerResponse) => {
        reply.writeHead(401, {
          "content-type": "text/plain",
          "www-authenticate": 'Bearer error="invalid_token"',
        });
        reply.end("The access token could not be verified.");
        return true;
      },
    );
    closing.push(() => notes.close());

    const world = createServiceWorld({
      root,
      secrets,
      mintIdToken: async () => wrongAudJwt,
    });

    await expect(
      world.service.add("mcp", {
        name: "OneSignal",
        runs: notes.url,
        googleAuth: { mode: "gcloud-id-token" },
      }),
    ).rejects.toThrow(wrongClientId);
  });
});
