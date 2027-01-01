import { describe, expect, it, vi } from "vitest";
import { normalizeAgentRegistryServers } from "./agentRegistry";

// Stated intent: INA-34 generic custom-domain Cloud Run OIDC and OAuth probing
// in Agent Registry auto-sync (alongside *.run.app), without host hardcoding.

describe("normalizeAgentRegistryServers custom-domain auth probing", () => {
  it("classifies custom-domain Cloud Run IAM endpoints as gcloud-id-token on HTTP 401/403", async () => {
    const fetchImpl = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://mcp.apps.example.com/ads/mcp" && init?.method === "POST") {
        return new Response("Your client does not have permission", {
          status: 403,
          headers: { "WWW-Authenticate": "Bearer" },
        });
      }
      if (url === "https://compass.example.org/mcp" && init?.method === "POST") {
        return new Response("Unauthorized", { status: 401 });
      }
      return new Response("Not Found", { status: 404 });
    });

    const servers = await normalizeAgentRegistryServers({
      location: "global",
      quotaProject: "example-project",
      fetchImpl,
      rawServers: [
        {
          name: "projects/1/locations/global/mcpServers/ads_custom",
          displayName: "Ads MCP",
          interfaces: [{ url: "https://mcp.apps.example.com/ads/mcp" }],
        },
        {
          name: "projects/1/locations/global/mcpServers/compass_custom",
          displayName: "Compass MCP",
          interfaces: [{ url: "https://compass.example.org/mcp" }],
        },
      ],
    });

    const byId = new Map(servers.map((server) => [server.id, server]));
    expect(byId.get("ads_custom")).toMatchObject({
      runs: "https://mcp.apps.example.com/ads/mcp",
      authMode: "gcloud-id-token",
      status: "ready",
    });
    expect(byId.get("compass_custom")).toMatchObject({
      runs: "https://compass.example.org/mcp",
      authMode: "gcloud-id-token",
      status: "ready",
    });
  });

  it("distinguishes Google OAuth, third-party OAuth, and public endpoints on custom domains", async () => {
    const fetchImpl = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      // Path-scoped RFC 9728 metadata for a Google OAuth server sharing an ALB host
      if (
        url === "https://mcp.apps.example.com/.well-known/oauth-protected-resource/analytics/mcp"
      ) {
        return new Response(
          JSON.stringify({
            authorization_servers: ["https://accounts.google.com"],
            scopes_supported: ["openid", "https://www.googleapis.com/auth/analytics.readonly"],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      // Third-party OAuth server advertising RFC 9728 metadata via WWW-Authenticate on 401
      if (url === "https://mcp.vendor.example/v1/mcp" && init?.method === "POST") {
        return new Response("Unauthorized", {
          status: 401,
          headers: {
            "WWW-Authenticate":
              'Bearer resource_metadata="https://mcp.vendor.example/oauth-resource-meta"',
          },
        });
      }
      if (url === "https://mcp.vendor.example/oauth-resource-meta") {
        return new Response(
          JSON.stringify({
            authorization_servers: ["https://auth.vendor.example"],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      // Public unauthenticated MCP server returning HTTP 200 on initialize
      if (url === "https://public.example.net/mcp" && init?.method === "POST") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const servers = await normalizeAgentRegistryServers({
      location: "global",
      quotaProject: "example-project",
      fetchImpl,
      rawServers: [
        {
          name: "projects/1/locations/global/mcpServers/analytics_custom",
          displayName: "Analytics Custom",
          interfaces: [{ url: "https://mcp.apps.example.com/analytics/mcp" }],
        },
        {
          name: "projects/1/locations/global/mcpServers/vendor_oauth",
          displayName: "Vendor OAuth MCP",
          interfaces: [{ url: "https://mcp.vendor.example/v1/mcp" }],
        },
        {
          name: "projects/1/locations/global/mcpServers/public_custom",
          displayName: "Public MCP",
          interfaces: [{ url: "https://public.example.net/mcp" }],
        },
      ],
    });

    const byId = new Map(servers.map((server) => [server.id, server]));
    expect(byId.get("analytics_custom")).toMatchObject({
      runs: "https://mcp.apps.example.com/analytics/mcp",
      authMode: "google-oauth",
      scopes: ["openid", "https://www.googleapis.com/auth/analytics.readonly"],
      status: "ready",
    });
    expect(byId.get("vendor_oauth")).toMatchObject({
      runs: "https://mcp.vendor.example/v1/mcp",
      authMode: "none",
      status: "ready",
    });
    expect(byId.get("public_custom")).toMatchObject({
      runs: "https://public.example.net/mcp",
      authMode: "none",
      status: "ready",
    });
  });

  it("keeps custom domains as authMode none when probe is false while defaulting *.run.app to gcloud-id-token", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("fetch should not be called when probe is false");
    });

    const servers = await normalizeAgentRegistryServers({
      location: "global",
      quotaProject: "example-project",
      probe: false,
      fetchImpl,
      rawServers: [
        {
          name: "projects/1/locations/global/mcpServers/custom_no_probe",
          displayName: "Custom No Probe",
          interfaces: [{ url: "https://mcp.apps.example.com/ads/mcp" }],
        },
        {
          name: "projects/1/locations/global/mcpServers/run_app_no_probe",
          displayName: "Run App No Probe",
          interfaces: [{ url: "https://ads-mcp-123.europe-west3.run.app/mcp" }],
        },
      ],
    });

    const byId = new Map(servers.map((server) => [server.id, server]));
    expect(byId.get("custom_no_probe")?.authMode).toBe("none");
    expect(byId.get("run_app_no_probe")?.authMode).toBe("gcloud-id-token");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
