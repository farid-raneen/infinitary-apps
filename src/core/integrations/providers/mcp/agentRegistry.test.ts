import { agentRegistryDiscoverResultSchema } from "@shared/agentRegistry";
import { describe, expect, it, vi } from "vitest";
import {
  classifyDefaultOffTools,
  discoverAgentRegistryServers,
  isInternalDataConnectorUrl,
  normalizeAgentRegistryServers,
  selectPreferredUrl,
} from "./agentRegistry";
import { type AgentRegistrySyncTarget, syncAgentRegistryServers } from "./agentRegistrySync";

// Stated intent: SCR-84 Vertex AI Agent Registry MCP discovery, endpoint mapping,
// idempotent sync, and default-Off gating for destructive/live-send tools.

describe("classifyDefaultOffTools", () => {
  it("flags all 7 live-send messaging tools Off by default while keeping reads and non-send tools enabled", () => {
    const tools = [
      { name: "send_push_notification", readOnly: false },
      { name: "send_advanced_push_notification", readOnly: false },
      { name: "send_email", readOnly: false },
      { name: "send_advanced_email", readOnly: false },
      { name: "send_sms", readOnly: false },
      { name: "send_advanced_sms", readOnly: false },
      { name: "send_transactional_message", readOnly: false },
      { name: "list_notifications", readOnly: true },
      { name: "view_messages", readOnly: true },
      { name: "get_app", readOnly: true },
      { name: "create_segment", readOnly: false },
    ];

    expect(classifyDefaultOffTools(tools)).toEqual([
      "send_advanced_email",
      "send_advanced_push_notification",
      "send_advanced_sms",
      "send_email",
      "send_push_notification",
      "send_sms",
      "send_transactional_message",
    ]);
  });

  it("honors destructiveHint and explicit extraDeny while respecting includeDestructive=false", () => {
    const tools = [
      { name: "reset_workspace", readOnly: false, destructive: true },
      { name: "send_email", readOnly: false },
      { name: "custom_action", readOnly: false },
      { name: "read_status", readOnly: true, destructive: true },
    ];

    expect(classifyDefaultOffTools(tools, { includeDestructive: true })).toEqual([
      "reset_workspace",
      "send_email",
    ]);
    expect(
      classifyDefaultOffTools(tools, {
        includeDestructive: false,
        extraDeny: ["custom_action"],
      }),
    ).toEqual(["custom_action"]);
  });
});

describe("URL helpers", () => {
  it("detects internal Discovery Engine dataConnector/mcp URLs", () => {
    expect(
      isInternalDataConnectorUrl(
        "https://discoveryengine.googleapis.com/v1alpha/projects/123/locations/global/collections/default_collection/dataConnector/mcp",
      ),
    ).toBe(true);
    expect(isInternalDataConnectorUrl("https://bigquery.googleapis.com/mcp")).toBe(false);
  });

  it("deduplicates regional URLs preferring location match or global endpoint", () => {
    const urls = [
      "https://asia-east1-aiplatform.googleapis.com/mcp",
      "https://europe-west3-aiplatform.googleapis.com/mcp",
      "https://aiplatform.googleapis.com/mcp",
    ];
    expect(selectPreferredUrl(urls, "europe-west3")).toBe(
      "https://europe-west3-aiplatform.googleapis.com/mcp",
    );
    expect(selectPreferredUrl(urls, "global")).toBe("https://aiplatform.googleapis.com/mcp");
  });
});

describe("normalizeAgentRegistryServers", () => {
  it("classifies built-ins, maps internal connectors, probes Cloud Run auth, and marks existing rows", async () => {
    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (
        url ===
        "https://analytics-mcp-12345.europe-west3.run.app/.well-known/oauth-protected-resource"
      ) {
        return new Response(
          JSON.stringify({
            authorization_servers: ["https://accounts.google.com"],
            scopes_supported: [
              "openid",
              "email",
              "https://www.googleapis.com/auth/analytics.readonly",
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (
        url ===
        "https://messaging-mcp-12345.europe-west3.run.app/.well-known/oauth-protected-resource"
      ) {
        return new Response("Not Found", { status: 404 });
      }
      if (url === "https://messaging-mcp-12345.europe-west3.run.app/mcp") {
        return new Response("Unauthorized", { status: 401 });
      }
      return new Response("Not Found", { status: 404 });
    });

    const servers = await normalizeAgentRegistryServers({
      location: "global",
      quotaProject: "example-quota-proj",
      existingRuns: new Set(["https://bigquery.googleapis.com/mcp/"]),
      fetchImpl,
      rawServers: [
        {
          name: "projects/1/locations/global/mcpServers/github_1",
          displayName: "GitHub",
          interfaces: [
            { url: "https://discoveryengine.googleapis.com/v1alpha/projects/1/dataConnector/mcp" },
          ],
        },
        {
          name: "projects/1/locations/global/mcpServers/gmail_1",
          displayName: "Gmail",
          interfaces: [{ url: "https://gmailmcp.googleapis.com/mcp/v1" }],
        },
        {
          name: "projects/1/locations/global/mcpServers/linear_1",
          displayName: "Linear",
          interfaces: [
            { url: "https://discoveryengine.googleapis.com/v1alpha/projects/1/dataConnector/mcp" },
          ],
        },
        {
          name: "projects/1/locations/global/mcpServers/chat_1",
          displayName: "Google Chat",
          interfaces: [
            { url: "https://discoveryengine.googleapis.com/v1alpha/projects/1/dataConnector/mcp" },
          ],
        },
        {
          name: "projects/1/locations/global/mcpServers/internal_only_1",
          displayName: "Custom Internal Connector",
          interfaces: [
            { url: "https://discoveryengine.googleapis.com/v1alpha/projects/1/dataConnector/mcp" },
          ],
        },
        {
          name: "projects/1/locations/global/mcpServers/bigquery_1",
          displayName: "BigQuery",
          interfaces: [{ url: "https://bigquery.googleapis.com/mcp" }],
        },
        {
          name: "projects/1/locations/global/mcpServers/analytics_1",
          displayName: "Analytics MCP",
          interfaces: [{ url: "https://analytics-mcp-12345.europe-west3.run.app/mcp" }],
        },
        {
          name: "projects/1/locations/global/mcpServers/messaging_1",
          displayName: "Messaging MCP",
          interfaces: [{ url: "https://messaging-mcp-12345.europe-west3.run.app/mcp" }],
          tools: [
            { name: "list_messages", annotations: { readOnlyHint: true } },
            { name: "send_push_notification", annotations: { readOnlyHint: false } },
            { name: "send_email", annotations: { readOnlyHint: false } },
          ],
        },
      ],
    });

    const byId = new Map(servers.map((s) => [s.id, s]));
    expect(byId.get("github_1")?.status).toBe("builtin");
    expect(byId.get("gmail_1")?.status).toBe("builtin");
    expect(byId.get("linear_1")).toMatchObject({
      runs: "https://mcp.linear.app/mcp",
      authMode: "none",
      status: "ready",
    });
    expect(byId.get("chat_1")).toMatchObject({
      runs: "https://chatmcp.googleapis.com/mcp/v1",
      authMode: "google-oauth",
      quotaProject: "example-quota-proj",
      status: "ready",
    });
    expect(byId.get("internal_only_1")?.status).toBe("unsupported-internal");
    expect(byId.get("bigquery_1")).toMatchObject({
      runs: "https://bigquery.googleapis.com/mcp",
      authMode: "google-oauth",
      quotaProject: "example-quota-proj",
      status: "already-connected",
    });
    expect(byId.get("analytics_1")).toMatchObject({
      runs: "https://analytics-mcp-12345.europe-west3.run.app/mcp",
      authMode: "google-oauth",
      scopes: ["openid", "email", "https://www.googleapis.com/auth/analytics.readonly"],
      status: "ready",
    });
    expect(byId.get("messaging_1")).toMatchObject({
      runs: "https://messaging-mcp-12345.europe-west3.run.app/mcp",
      authMode: "gcloud-id-token",
      status: "ready",
      defaultOffTools: ["send_email", "send_push_notification"],
      toolCount: 3,
    });
  });
});

describe("discoverAgentRegistryServers", () => {
  it("paginates Agent Registry and filters by Discovery Engine dataStoreIds when engine is given", async () => {
    const fetchImpl = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe("Bearer test-access-token");
      expect(headers.get("x-goog-user-project")).toBe("demo-project");

      if (url.includes("/engines/demo-engine")) {
        return new Response(JSON.stringify({ dataStoreIds: ["merchant_1"] }), { status: 200 });
      }
      if (url.includes("pageToken=p2")) {
        return new Response(
          JSON.stringify({
            mcpServers: [
              {
                name: "projects/demo-project/locations/global/mcpServers/merchant_1",
                displayName: "Merchant Center",
                interfaces: [{ url: "https://merchantapi.googleapis.com/mcp" }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          mcpServers: [
            {
              name: "projects/demo-project/locations/global/mcpServers/unused_api",
              displayName: "Unused API",
              interfaces: [{ url: "https://storage.googleapis.com/mcp" }],
            },
          ],
          nextPageToken: "p2",
        }),
        { status: 200 },
      );
    });

    const result = await discoverAgentRegistryServers(
      { project: "demo-project", engine: "demo-engine", probe: false },
      {
        env: () => ({}),
        accessToken: "test-access-token",
        fetchImpl,
      },
    );

    expect(result.project).toBe("demo-project");
    expect(result.location).toBe("global");
    expect(result.engine).toBe("demo-engine");
    expect(result.servers).toHaveLength(1);
    expect(result.servers[0]).toMatchObject({
      id: "merchant_1",
      runs: "https://merchantapi.googleapis.com/mcp",
      authMode: "google-oauth",
      scopes: ["https://www.googleapis.com/auth/content"],
      quotaProject: "demo-project",
      status: "ready",
    });
  });

  it("validates long URN mcpServerIds (>128 chars), Google Mail connectors, and GitHub Copilot MCP URLs against the published response schema", async () => {
    const longBigQueryUrn =
      "urn:mcp:projects-123456789012:projects:123456789012:locations:global:discoveryengine:collections:bigquery-data-warehouse_1791966934679:dataConnector";
    const longGmailUrn =
      "urn:mcp:projects-123456789012:projects:123456789012:locations:global:discoveryengine:collections:gmail_1779698712664:dataConnector";
    const longGitHubUrn =
      "urn:mcp:projects-123456789012:projects:123456789012:locations:global:discoveryengine:collections:example-github_1779648871984:dataConnector";
    expect(longBigQueryUrn.length).toBeGreaterThan(128);

    const servers = await normalizeAgentRegistryServers({
      location: "global",
      quotaProject: "demo-project",
      probe: false,
      rawServers: [
        {
          name: "projects/demo-project/locations/global/mcpServers/agentregistry-1",
          mcpServerId: longBigQueryUrn,
          displayName: "BigQuery - bigquery-data-warehouse_1791966934679",
          interfaces: [
            {
              url: "https://discoveryengine.googleapis.com/v1/projects/123456789012/locations/global/collections/bigquery-data-warehouse_1791966934679/dataConnector/mcp",
            },
            { url: "https://bigquery.googleapis.com/mcp" },
          ],
        },
        {
          name: "projects/demo-project/locations/global/mcpServers/agentregistry-2",
          mcpServerId: longGmailUrn,
          displayName: "Google Mail - gmail_1779698712664",
          interfaces: [
            {
              url: "https://discoveryengine.googleapis.com/v1/projects/123456789012/locations/global/collections/gmail_1779698712664/dataConnector/mcp",
            },
          ],
        },
        {
          name: "projects/demo-project/locations/global/mcpServers/agentregistry-3",
          mcpServerId: longGitHubUrn,
          displayName: "GitHub - example-github_1779648871984",
          interfaces: [
            {
              url: "https://discoveryengine.googleapis.com/v1/projects/123456789012/locations/global/collections/example-github_1779648871984/dataConnector/mcp",
            },
            { url: "https://api.githubcopilot.com/mcp/" },
          ],
        },
      ],
    });

    const parsed = agentRegistryDiscoverResultSchema.parse({
      project: "demo-project",
      location: "global",
      servers,
    });
    const byId = new Map(parsed.servers.map((server) => [server.id, server]));
    expect(byId.get(longBigQueryUrn)).toMatchObject({
      runs: "https://bigquery.googleapis.com/mcp",
      authMode: "google-oauth",
      status: "ready",
    });
    expect(byId.get(longGmailUrn)?.status).toBe("builtin");
    expect(byId.get(longGitHubUrn)?.status).toBe("builtin");
  });
});

describe("syncAgentRegistryServers", () => {
  it("adds servers with Google auth, turns destructive/live-send tools Off, skips duplicates, and isolates failures", async () => {
    const rows: Array<{
      id: string;
      kind: "mcp";
      name: string;
      runs: string;
      actions: Array<{
        name: string;
        label: string;
        effect: "reads" | "changes" | "sends";
        enabled: boolean;
        rule: "ask" | "never";
      }>;
    }> = [
      {
        id: "mcp-existing",
        kind: "mcp",
        name: "Existing",
        runs: "https://existing.example.com/mcp",
        actions: [],
      },
    ];

    const addCalls: unknown[] = [];
    const configureCalls: Array<{ id: string; actions: Record<string, boolean> }> = [];

    const makeView = () => ({
      integrations: rows.map((row) => ({
        ...row,
        account: null,
        health: "ok" as const,
        paused: false,
      })),
      addable: [],
    });

    const target: AgentRegistrySyncTarget = {
      view: makeView,
      add: async (_kind, input, signIn, _attempt, app) => {
        addCalls.push({ input, signIn, app });
        if (input.name === "Broken Server") {
          throw new Error("Connection refused");
        }
        const id = `mcp-${rows.length + 1}`;
        const actions =
          input.name === "Messaging MCP"
            ? [
                {
                  name: "list_messages",
                  label: "List messages",
                  effect: "reads" as const,
                  enabled: true,
                  rule: "ask" as const,
                },
                {
                  name: "send_push_notification",
                  label: "Send push",
                  effect: "changes" as const,
                  enabled: true,
                  rule: "ask" as const,
                },
                {
                  name: "send_email",
                  label: "Send email",
                  effect: "changes" as const,
                  enabled: true,
                  rule: "ask" as const,
                },
              ]
            : [
                {
                  name: "query",
                  label: "Query",
                  effect: "reads" as const,
                  enabled: true,
                  rule: "ask" as const,
                },
              ];
        rows.push({ id, kind: "mcp", name: input.name, runs: input.runs, actions });
        return { id, view: makeView() };
      },
      configure: (id, patch) => {
        if (patch.actions) {
          configureCalls.push({ id, actions: patch.actions });
          const row = rows.find((r) => r.id === id);
          if (row) {
            for (const action of row.actions) {
              if (patch.actions[action.name] === false) {
                action.enabled = false;
                action.rule = "never";
              }
            }
          }
        }
        return makeView();
      },
    };

    const result = await syncAgentRegistryServers(
      {
        servers: [
          {
            name: "Existing Duplicate",
            runs: "https://existing.example.com/mcp/",
            authMode: "none",
          },
          {
            name: "Messaging MCP",
            runs: "https://messaging-mcp-12345.europe-west3.run.app/mcp",
            authMode: "gcloud-id-token",
          },
          {
            name: "BigQuery MCP",
            runs: "https://bigquery.googleapis.com/mcp",
            authMode: "google-oauth",
            scopes: ["https://www.googleapis.com/auth/bigquery"],
            quotaProject: "demo-project",
          },
          {
            name: "Broken Server",
            runs: "https://broken.example.com/mcp",
            authMode: "none",
          },
        ],
        signIn: true,
        app: { clientId: "demo-client-id" },
        defaultOffDestructive: true,
      },
      target,
    );

    expect(result.skipped).toEqual([{ name: "Existing Duplicate", reason: "Already connected" }]);
    expect(result.added).toEqual([
      {
        id: "mcp-2",
        name: "Messaging MCP",
        disabledActions: ["send_email", "send_push_notification"],
      },
      {
        id: "mcp-3",
        name: "BigQuery MCP",
        disabledActions: [],
      },
    ]);
    expect(result.failed).toEqual([{ name: "Broken Server", error: "Connection refused" }]);
    expect(configureCalls).toEqual([
      {
        id: "mcp-2",
        actions: { send_email: false, send_push_notification: false },
      },
    ]);
    expect(addCalls[1]).toMatchObject({
      input: {
        name: "BigQuery MCP",
        googleAuth: {
          mode: "google-oauth",
          scopes: ["https://www.googleapis.com/auth/bigquery"],
          quotaProject: "demo-project",
        },
      },
      signIn: true,
      app: { clientId: "demo-client-id" },
    });
  });

  it("runs one combined-scope authorizeGoogleOAuth across selected google-oauth servers, skips already-connected scopes, and releases the batch", async () => {
    const rows: Array<{
      id: string;
      kind: "mcp";
      name: string;
      runs: string;
      actions: Array<{
        name: string;
        label: string;
        effect: "reads" | "changes" | "sends";
        enabled: boolean;
        rule: "ask" | "never";
      }>;
    }> = [
      {
        id: "mcp-already",
        kind: "mcp",
        name: "Already Connected",
        runs: "https://already.googleapis.com/mcp",
        actions: [],
      },
    ];
    const makeView = () => ({
      integrations: rows.map((row) => ({
        ...row,
        account: null,
        health: "ok" as const,
        paused: false,
      })),
      addable: [],
    });

    const authorizeCalls: unknown[] = [];
    const addCalls: Array<{
      name: string;
      signIn?: boolean;
      app?: unknown;
      preauthorized?: unknown;
    }> = [];
    let released = 0;
    const fakeBundle = { tag: "shared-google-bundle" };

    const target: AgentRegistrySyncTarget = {
      view: makeView,
      authorizeGoogleOAuth: async (options) => {
        authorizeCalls.push(options);
        return {
          bundle: fakeBundle,
          release: async () => {
            released += 1;
          },
        };
      },
      add: async (_kind, input, signIn, _attempt, app, preauthorized) => {
        addCalls.push({ name: input.name, signIn, app, preauthorized });
        const id = `mcp-${rows.length + 1}`;
        rows.push({ id, kind: "mcp", name: input.name, runs: input.runs, actions: [] });
        return { id, view: makeView() };
      },
      configure: () => makeView(),
    };

    const result = await syncAgentRegistryServers(
      {
        servers: [
          {
            name: "Already Connected",
            runs: "https://already.googleapis.com/mcp",
            authMode: "google-oauth",
            scopes: ["https://www.googleapis.com/auth/already-only"],
          },
          {
            name: "BigQuery MCP",
            runs: "https://bigquery.googleapis.com/mcp",
            authMode: "google-oauth",
            scopes: ["openid", "email", "https://www.googleapis.com/auth/bigquery"],
          },
          {
            name: "Analytics MCP",
            runs: "https://analytics.googleapis.com/mcp",
            authMode: "google-oauth",
            scopes: ["openid", "https://www.googleapis.com/auth/analytics.readonly"],
          },
          {
            name: "Cloud Run IAM MCP",
            runs: "https://iam-mcp.example.run.app/mcp",
            authMode: "gcloud-id-token",
          },
        ],
        signIn: true,
        attempt: "attempt-1",
        app: { clientId: "shared-client-id", clientSecret: "shared-secret" },
      },
      target,
    );

    expect(authorizeCalls).toEqual([
      {
        scopes: [
          "openid",
          "email",
          "https://www.googleapis.com/auth/bigquery",
          "https://www.googleapis.com/auth/analytics.readonly",
        ],
        attempt: "attempt-1",
        app: { clientId: "shared-client-id", clientSecret: "shared-secret" },
      },
    ]);
    expect(released).toBe(1);
    expect(result.skipped).toHaveLength(1);
    expect(result.added.map((entry) => entry.name)).toEqual([
      "BigQuery MCP",
      "Analytics MCP",
      "Cloud Run IAM MCP",
    ]);
    expect(addCalls).toEqual([
      { name: "BigQuery MCP", signIn: false, app: undefined, preauthorized: fakeBundle },
      { name: "Analytics MCP", signIn: false, app: undefined, preauthorized: fakeBundle },
      { name: "Cloud Run IAM MCP", signIn: true, app: undefined, preauthorized: undefined },
    ]);
  });

  it("isolates batch Google OAuth failure to google-oauth servers while allowing non-OAuth servers to sync", async () => {
    const rows: Array<{
      id: string;
      kind: "mcp";
      name: string;
      runs: string;
      actions: never[];
    }> = [];
    const makeView = () => ({
      integrations: rows.map((row) => ({
        ...row,
        account: null,
        health: "ok" as const,
        paused: false,
      })),
      addable: [],
    });

    const target: AgentRegistrySyncTarget = {
      view: makeView,
      authorizeGoogleOAuth: async () => {
        throw new Error("The sign-in was cancelled.");
      },
      add: async (_kind, input) => {
        const id = `mcp-${rows.length + 1}`;
        rows.push({ id, kind: "mcp", name: input.name, runs: input.runs, actions: [] });
        return { id, view: makeView() };
      },
      configure: () => makeView(),
    };

    const result = await syncAgentRegistryServers(
      {
        servers: [
          {
            name: "BigQuery MCP",
            runs: "https://bigquery.googleapis.com/mcp",
            authMode: "google-oauth",
            scopes: ["https://www.googleapis.com/auth/bigquery"],
          },
          {
            name: "Cloud Run IAM MCP",
            runs: "https://iam-mcp.example.run.app/mcp",
            authMode: "gcloud-id-token",
          },
        ],
        signIn: true,
        app: { clientId: "shared-client-id" },
      },
      target,
    );

    expect(result.failed).toEqual([{ name: "BigQuery MCP", error: "The sign-in was cancelled." }]);
    expect(result.added.map((entry) => entry.name)).toEqual(["Cloud Run IAM MCP"]);
  });

  // Stated intent: INA-16 non-OAuth Cloud Run IAM MCP sync with service account impersonation.
  it("forwards impersonateServiceAccount and target-origin audience for gcloud-id-token servers", async () => {
    const addCalls: Parameters<AgentRegistrySyncTarget["add"]>[1][] = [];
    const rows: { id: string; kind: "mcp"; name: string; runs: string; actions: [] }[] = [];
    const makeView = () => ({
      integrations: rows.map((row) => ({
        ...row,
        account: null,
        health: "ok" as const,
        paused: false,
      })),
      addable: [],
    });

    const target: AgentRegistrySyncTarget = {
      view: makeView,
      add: async (_kind, input) => {
        addCalls.push(input);
        const id = `mcp-${rows.length + 1}`;
        rows.push({ id, kind: "mcp", name: input.name, runs: input.runs, actions: [] });
        return { id, view: makeView() };
      },
      configure: () => makeView(),
    };

    const result = await syncAgentRegistryServers(
      {
        servers: [
          {
            name: "Messaging MCP",
            runs: "https://messaging-mcp-12345.europe-west3.run.app/mcp",
            authMode: "gcloud-id-token",
            impersonateServiceAccount: "invoker@example-project.iam.gserviceaccount.com",
          },
        ],
        signIn: false,
      },
      target,
    );

    expect(result.failed).toEqual([]);
    expect(result.added).toHaveLength(1);
    expect(addCalls[0]).toEqual({
      name: "Messaging MCP",
      runs: "https://messaging-mcp-12345.europe-west3.run.app/mcp",
      googleAuth: {
        mode: "gcloud-id-token",
        impersonateServiceAccount: "invoker@example-project.iam.gserviceaccount.com",
        audience: "https://messaging-mcp-12345.europe-west3.run.app",
      },
    });
  });
});
