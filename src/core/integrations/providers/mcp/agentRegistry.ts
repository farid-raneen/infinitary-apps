import { execFile } from "node:child_process";
import type {
  AgentRegistryAuthMode,
  AgentRegistryDiscoveredServer,
  AgentRegistryDiscoverInput,
  AgentRegistryDiscoverResult,
  AgentRegistryServerStatus,
} from "@shared/agentRegistry";
import { GOOGLE_MCP_SERVICES, INTEGRATION_NAME_MAX } from "@shared/integrations";
import { hostPlatform } from "../../../platform";
import { actionName } from "./mcpActions";
import { findProgram } from "./program";

/**
 * Vertex AI Agent Registry MCP discovery, endpoint normalization, auth mode
 * classification, and default-Off gating for destructive/live-send tools
 * (docs/integrations.md, "Vertex AI Agent Registry").
 *
 * All discovery and mapping logic is completely generic: no project IDs,
 * service URLs, or accounts are hardcoded.
 */

const AGENT_REGISTRY_ORIGIN = "https://agentregistry.googleapis.com";
const DISCOVERY_ENGINE_ORIGIN = "https://discoveryengine.googleapis.com";
const GOOGLE_ACCOUNTS_ISSUER = "https://accounts.google.com";
const REQUEST_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 5_000;

const WINDOWS_BATCH = /\.(?:bat|cmd)$/i;
const UNSAFE_BATCH_PATH_CHARS = /["\r\n%&|<>^!]/;

/** Raw MCP server entry as returned by Agent Registry v1alpha. */
export type RawAgentRegistryServer = {
  name?: string;
  mcpServerId?: string;
  displayName?: string;
  description?: string;
  interfaces?: Array<{ url?: string; protocolBinding?: string }>;
  url?: string;
  endpoint?: string;
  tools?: Array<{
    name?: string;
    description?: string;
    annotations?: {
      readOnlyHint?: boolean;
      destructiveHint?: boolean;
      openWorldHint?: boolean;
    };
  }>;
  attributes?: Record<string, unknown>;
};

export type AgentRegistryFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

export type GcloudAccessTokenMinter = (options: { env: NodeJS.ProcessEnv }) => Promise<string>;

export type ToolPolicyCandidate = {
  name: string;
  readOnly?: boolean;
  destructive?: boolean;
  effect?: "reads" | "changes" | "sends";
};

/**
 * Generic patterns for outbound live-send / broadcast messaging tools and
 * high-impact destructive operations that should start Off on initial sync.
 */
const LIVE_SEND_TOOL_PATTERN =
  /^(?:send|broadcast|dispatch|publish)_(?:[a-z0-9_]*_)?(?:push|push_notification|notification|email|sms|mms|transactional_message|campaign|blast|alert|message)$/;

const DESTRUCTIVE_TOOL_PATTERN =
  /^(?:delete|destroy|drop|purge|wipe|revoke|terminate)_(?:all|database|table|project|account|cluster|bucket|environment|production|users?)(?:_|$)/;

/** Whether a normalized action name represents a live-send or high-impact destructive tool. */
export function isLiveSendOrDestructiveToolName(normalizedName: string): boolean {
  return (
    LIVE_SEND_TOOL_PATTERN.test(normalizedName) || DESTRUCTIVE_TOOL_PATTERN.test(normalizedName)
  );
}

/**
 * Determines which discovered or connected actions should start Off on initial
 * sync: honors MCP `destructiveHint`, generic live-send/destructive tool
 * patterns (never flagging read-only tools), and any caller-supplied deny list.
 */
export function classifyDefaultOffTools(
  tools: readonly ToolPolicyCandidate[],
  options?: {
    includeDestructive?: boolean;
    extraDeny?: readonly string[];
  },
): string[] {
  const includeDestructive = options?.includeDestructive !== false;
  const denySet = new Set(
    (options?.extraDeny ?? [])
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => actionName(entry, new Set())),
  );
  const off = new Set<string>();
  for (const tool of tools) {
    const raw = tool.name.trim();
    if (!raw) continue;
    const normalized = actionName(raw, new Set());
    if (denySet.has(normalized)) {
      off.add(normalized);
      continue;
    }
    if (!includeDestructive) continue;
    if (tool.readOnly === true || tool.effect === "reads") continue;
    if (tool.destructive === true || isLiveSendOrDestructiveToolName(normalized)) {
      off.add(normalized);
    }
  }
  return [...off].sort();
}

function envLookupCaseInsensitive(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (env[name] !== undefined) return env[name];
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) if (key.toUpperCase() === upper) return value;
  return undefined;
}

/** Mint a Google Cloud OAuth access token via `gcloud auth print-access-token`. */
export function mintGcloudAccessToken(options: {
  env: NodeJS.ProcessEnv;
  platform?: string;
}): Promise<string> {
  const found = findProgram("gcloud", { cwd: process.cwd(), env: options.env });
  if (!("found" in found)) {
    return Promise.reject(
      // i18n-exempt: provider error string matching mcpIntegration's own English error messages
      new Error("Google Cloud CLI (gcloud) could not be found on this computer."),
    );
  }
  const platform = options.platform ?? hostPlatform();
  const gcloudArgs = ["auth", "print-access-token"];
  const isWindowsBatch = platform === "win32" && WINDOWS_BATCH.test(found.found);
  let file = found.found;
  let args = gcloudArgs;
  let windowsVerbatimArguments = false;
  if (isWindowsBatch) {
    if (UNSAFE_BATCH_PATH_CHARS.test(found.found)) {
      return Promise.reject(
        // i18n-exempt: provider error string matching mcpIntegration's own English error messages
        new Error("Google Cloud CLI (gcloud) path contains unsupported characters."),
      );
    }
    file = envLookupCaseInsensitive(options.env, "COMSPEC") || "cmd.exe";
    args = ["/d", "/s", "/c", `""${found.found}" ${gcloudArgs.join(" ")}"`];
    windowsVerbatimArguments = true;
  }
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        env: options.env,
        timeout: REQUEST_TIMEOUT_MS,
        maxBuffer: 64 * 1024,
        windowsHide: true,
        ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      },
      (error, stdout) => {
        if (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT") {
            // i18n-exempt: provider error string matching mcpIntegration's own English error messages
            reject(new Error("Google Cloud CLI (gcloud) could not be found on this computer."));
            return;
          }
          reject(
            new Error(
              // i18n-exempt: provider error string matching mcpIntegration's own English error messages
              "Could not read a Google Cloud access token with gcloud. Check that you are signed in with gcloud auth login.",
            ),
          );
          return;
        }
        const token = stdout.trim();
        if (!token || /[\r\n\s]/.test(token)) {
          // i18n-exempt: provider error string matching mcpIntegration's own English error messages
          reject(new Error("gcloud returned an unusable access token."));
          return;
        }
        resolve(token);
      },
    );
  });
}

/** Whether a URL points to Discovery Engine's internal-only `dataConnector/mcp` endpoint. */
export function isInternalDataConnectorUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    const path = parsed.pathname.toLowerCase();
    return (
      path.includes("/dataconnector/mcp") ||
      (parsed.hostname.endsWith("discoveryengine.googleapis.com") &&
        path.includes("/dataconnectors/"))
    );
  } catch {
    return false;
  }
}

/** Normalize an endpoint URL for comparison against already-connected MCP rows. */
export function normalizeEndpointUrl(raw: string): string {
  try {
    const parsed = new URL(raw.trim());
    parsed.hash = "";
    const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return raw.trim().toLowerCase();
  }
}

function serverSlug(raw: RawAgentRegistryServer, index: number): string {
  const candidate =
    raw.mcpServerId?.trim() || raw.name?.split("/").filter(Boolean).at(-1) || `server-${index + 1}`;
  return candidate.slice(0, 512);
}

function cleanDisplayName(raw: RawAgentRegistryServer, slug: string): string {
  const candidate = (raw.displayName?.trim() || slug)
    .replace(/\s+/g, " ")
    .slice(0, INTEGRATION_NAME_MAX)
    .trim();
  // i18n-exempt: fallback server identifier when Agent Registry omits displayName
  return candidate || "MCP server";
}

function extractCandidateUrls(raw: RawAgentRegistryServer): string[] {
  const urls: string[] = [];
  if (Array.isArray(raw.interfaces)) {
    for (const iface of raw.interfaces) {
      if (typeof iface?.url === "string" && iface.url.trim()) urls.push(iface.url.trim());
    }
  }
  if (typeof raw.url === "string" && raw.url.trim()) urls.push(raw.url.trim());
  if (typeof raw.endpoint === "string" && raw.endpoint.trim()) urls.push(raw.endpoint.trim());
  return [...new Set(urls)];
}

/**
 * Picks one best HTTPS URL when an Agent Registry entry lists many regional
 * URLs (e.g. Vertex AI `aiplatform` listing hundreds of regional endpoints).
 */
export function selectPreferredUrl(urls: readonly string[], location: string): string | null {
  const httpsUrls = urls.filter((url) => {
    try {
      return new URL(url).protocol === "https:" && !isInternalDataConnectorUrl(url);
    } catch {
      return false;
    }
  });
  if (httpsUrls.length === 0) return null;
  if (httpsUrls.length === 1) return httpsUrls[0] ?? null;

  const loc = location.toLowerCase();
  const byLocation = httpsUrls.find((url) => {
    const host = new URL(url).hostname.toLowerCase();
    return host.startsWith(`${loc}-`) || host.includes(`.${loc}.`);
  });
  if (byLocation) return byLocation;

  const globalUrl = httpsUrls.find((url) => {
    const host = new URL(url).hostname.toLowerCase();
    return !/^[a-z]+-[a-z]+[0-9]-/.test(host);
  });
  return globalUrl ?? httpsUrls[0] ?? null;
}

type KnownServiceMapping =
  | { kind: "builtin"; reason: string }
  | {
      kind: "direct";
      runs: string;
      authMode: AgentRegistryAuthMode;
      scopes?: string[];
      usesQuotaProject?: boolean;
    };

const GOOGLE_WORKSPACE_BUILTIN_HOSTS = new Map<string, string>([
  ["gmailmcp.googleapis.com", "gmail"],
  ["calendarmcp.googleapis.com", "calendar"],
  ["drivemcp.googleapis.com", "drive"],
  ["docsmcp.googleapis.com", "docs"],
  ["sheetsmcp.googleapis.com", "sheets"],
  ["chatmcp.googleapis.com", "chat"],
]);

const GOOGLE_CLOUD_API_SCOPES = new Map<string, string[]>([
  ["bigquery.googleapis.com", ["https://www.googleapis.com/auth/bigquery"]],
  ["merchantapi.googleapis.com", ["https://www.googleapis.com/auth/content"]],
  [
    "chatmcp.googleapis.com",
    [
      "https://www.googleapis.com/auth/chat.messages",
      "https://www.googleapis.com/auth/chat.spaces.readonly",
      "https://www.googleapis.com/auth/chat.memberships.readonly",
    ],
  ],
]);

function hasBuiltInGoogleService(service: string): boolean {
  return (GOOGLE_MCP_SERVICES as readonly string[]).includes(service);
}

/**
 * Classifies known built-in integrations and direct public replacements for
 * internal Discovery Engine `dataConnector/mcp` entries.
 */
function classifyKnownService(
  raw: RawAgentRegistryServer,
  slug: string,
  urls: readonly string[],
): KnownServiceMapping | undefined {
  const haystack = `${slug} ${raw.displayName ?? ""}`.toLowerCase();
  const hosts = urls
    .map((url) => {
      try {
        return new URL(url).hostname.toLowerCase();
      } catch {
        return "";
      }
    })
    .filter(Boolean);

  for (const host of hosts) {
    if (host === "api.githubcopilot.com") {
      return {
        kind: "builtin",
        // i18n-exempt: diagnostic status reason surfaced in preview
        reason: "Covered by built-in GitHub integration",
      };
    }
    const ws = GOOGLE_WORKSPACE_BUILTIN_HOSTS.get(host);
    if (ws && hasBuiltInGoogleService(ws)) {
      return {
        kind: "builtin",
        // i18n-exempt: diagnostic status reason surfaced in preview
        reason: "Covered by built-in Google integration",
      };
    }
  }

  const onlyInternal = urls.length > 0 && urls.every((url) => isInternalDataConnectorUrl(url));
  if (!onlyInternal && urls.length > 0) return undefined;

  if (/(?:^|[^a-z])github(?:$|[^a-z])/.test(haystack)) {
    return {
      kind: "builtin",
      // i18n-exempt: diagnostic status reason surfaced in preview
      reason: "Covered by built-in GitHub integration",
    };
  }
  if (
    /(?:^|[^a-z])(gmail|google[\s_-]?mail|google[\s_-]?calendar|google[\s_-]?drive|google[\s_-]?docs|google[\s_-]?sheets)(?:$|[^a-z])/.test(
      haystack,
    )
  ) {
    return {
      kind: "builtin",
      // i18n-exempt: diagnostic status reason surfaced in preview
      reason: "Covered by built-in Google integration",
    };
  }
  if (/(?:^|[^a-z])(google[\s_-]?chat|chat)(?:$|[^a-z])/.test(haystack)) {
    if (hasBuiltInGoogleService("chat")) {
      return {
        kind: "builtin",
        // i18n-exempt: diagnostic status reason surfaced in preview
        reason: "Covered by built-in Google integration",
      };
    }
    return {
      kind: "direct",
      runs: "https://chatmcp.googleapis.com/mcp/v1",
      authMode: "google-oauth",
      scopes: GOOGLE_CLOUD_API_SCOPES.get("chatmcp.googleapis.com"),
      usesQuotaProject: true,
    };
  }
  if (/(?:^|[^a-z])linear(?:$|[^a-z])/.test(haystack)) {
    return {
      kind: "direct",
      runs: "https://mcp.linear.app/mcp",
      authMode: "none",
    };
  }
  if (/(?:^|[^a-z])notion(?:$|[^a-z])/.test(haystack)) {
    return {
      kind: "direct",
      runs: "https://mcp.notion.com/mcp",
      authMode: "none",
    };
  }
  if (/(?:^|[^a-z])atlassian(?:$|[^a-z])/.test(haystack)) {
    return {
      kind: "direct",
      runs: "https://mcp.atlassian.com/v2/mcp",
      authMode: "none",
    };
  }
  return undefined;
}

type OAuthProtectedResourceMetadata = {
  authorization_servers?: unknown;
  scopes_supported?: unknown;
};

/**
 * Fetches an RFC 9728 OAuth Protected Resource Metadata document and classifies
 * whether it advertises Google OAuth (`google-oauth`) or a third-party OAuth
 * server (`none`). Returns `null` when the URL does not return usable metadata.
 */
async function probeProtectedResourceMetadata(
  metadataUrl: string,
  fetchImpl: AgentRegistryFetch,
): Promise<{ authMode: AgentRegistryAuthMode; scopes?: string[] } | null> {
  try {
    const metaResp = await fetchImpl(metadataUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!metaResp.ok) return null;
    const data = (await metaResp.json().catch(() => null)) as OAuthProtectedResourceMetadata | null;
    const servers = Array.isArray(data?.authorization_servers)
      ? data.authorization_servers.filter((v): v is string => typeof v === "string")
      : [];
    const scopes = Array.isArray(data?.scopes_supported)
      ? data.scopes_supported.filter(
          (v): v is string => typeof v === "string" && v.trim().length > 0,
        )
      : [];
    if (
      servers.some((s) => s.startsWith(GOOGLE_ACCOUNTS_ISSUER)) ||
      scopes.some((s) => s.startsWith("https://www.googleapis.com/auth/"))
    ) {
      return {
        authMode: "google-oauth",
        ...(scopes.length > 0 ? { scopes } : {}),
      };
    }
    if (servers.length > 0) {
      return { authMode: "none" };
    }
  } catch {
    // Fall through to the next metadata URL or endpoint probe.
  }
  return null;
}

/** Extracts an RFC 9728 `resource_metadata` URL from a `WWW-Authenticate` header, if present. */
function extractResourceMetadataUrl(wwwAuthenticate: string | null): string | null {
  if (!wwwAuthenticate) return null;
  const match = /\bresource_metadata=(?:"([^"]+)"|([^\s,;]+))/i.exec(wwwAuthenticate);
  return match?.[1] ?? match?.[2] ?? null;
}

/**
 * Probes an HTTPS MCP server (direct `*.run.app` or custom-domain) to
 * distinguish per-user 3LO Google OAuth (RFC 9728 protected resource metadata)
 * from Cloud Run IAM (HTTP 401/403 without third-party RFC 9728 OAuth metadata).
 */
async function probeCloudRunAuth(
  endpointUrl: string,
  fetchImpl: AgentRegistryFetch,
): Promise<{ authMode: AgentRegistryAuthMode; scopes?: string[] }> {
  const parsedUrl = new URL(endpointUrl);
  const origin = parsedUrl.origin;
  const pathname = parsedUrl.pathname.replace(/\/+$/, "");
  // Check path-scoped metadata first (RFC 9728 §3.1) so multiple MCP services
  // behind one shared custom-domain load balancer can advertise distinct auth.
  const metadataUrls =
    pathname && pathname !== "/"
      ? [
          `${origin}/.well-known/oauth-protected-resource${pathname}`,
          `${origin}/.well-known/oauth-protected-resource`,
        ]
      : [`${origin}/.well-known/oauth-protected-resource`];

  for (const metadataUrl of metadataUrls) {
    const metadataResult = await probeProtectedResourceMetadata(metadataUrl, fetchImpl);
    if (metadataResult) return metadataResult;
  }

  try {
    const probeResp = await fetchImpl(endpointUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        // i18n-exempt: HTTP Accept header value
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "infinitary-probe", version: "1.0.0" },
        },
      }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (probeResp.status === 401 || probeResp.status === 403) {
      const resourceMetadata = extractResourceMetadataUrl(
        probeResp.headers.get("www-authenticate"),
      );
      if (resourceMetadata) {
        try {
          const resolved = new URL(resourceMetadata, origin);
          if (resolved.protocol === "https:" && resolved.origin === origin) {
            const challengeMeta = await probeProtectedResourceMetadata(resolved.href, fetchImpl);
            if (challengeMeta) return challengeMeta;
          }
        } catch {
          // Invalid metadata URL; fall through to standard MCP OAuth handling.
        }
        // Advertising RFC 9728 resource_metadata indicates OAuth, not Cloud Run IAM.
        return { authMode: "none" };
      }
      return { authMode: "gcloud-id-token" };
    }
  } catch {
    // Unreachable during probe; leave as standard or fall back cleanly.
  }
  return { authMode: "none" };
}

/**
 * Classifies authentication mode for a mapped HTTPS MCP endpoint.
 */
async function classifyEndpointAuth(
  endpointUrl: string,
  quotaProject: string,
  probe: boolean,
  fetchImpl: AgentRegistryFetch,
): Promise<{
  authMode: AgentRegistryAuthMode;
  scopes?: string[];
  quotaProject?: string;
}> {
  const parsed = new URL(endpointUrl);
  const host = parsed.hostname.toLowerCase();
  if (host.endsWith(".googleapis.com")) {
    const scopes = GOOGLE_CLOUD_API_SCOPES.get(host) ?? [
      "https://www.googleapis.com/auth/cloud-platform",
    ];
    return {
      authMode: "google-oauth",
      scopes,
      quotaProject,
    };
  }
  if (host.endsWith(".run.app")) {
    if (probe) {
      return probeCloudRunAuth(endpointUrl, fetchImpl);
    }
    return { authMode: "gcloud-id-token" };
  }
  if (probe && parsed.protocol === "https:") {
    return probeCloudRunAuth(endpointUrl, fetchImpl);
  }
  return { authMode: "none" };
}

/**
 * Normalizes raw Agent Registry MCP server entries into previewable,
 * deduplicated rows with endpoint mapping, auth mode classification, and
 * default-Off tool lists.
 */
export async function normalizeAgentRegistryServers(options: {
  rawServers: readonly RawAgentRegistryServer[];
  location: string;
  quotaProject: string;
  existingRuns?: ReadonlySet<string>;
  allowedIds?: ReadonlySet<string>;
  probe?: boolean;
  fetchImpl?: AgentRegistryFetch;
}): Promise<AgentRegistryDiscoveredServer[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const probe = options.probe !== false;
  const existing = new Set(
    [...(options.existingRuns ?? [])].map((url) => normalizeEndpointUrl(url)),
  );
  const results: AgentRegistryDiscoveredServer[] = [];
  const seenUrls = new Set<string>();

  for (let i = 0; i < options.rawServers.length; i += 1) {
    const raw = options.rawServers[i];
    if (!raw) continue;
    const slug = serverSlug(raw, i);
    if (options.allowedIds && options.allowedIds.size > 0) {
      const lowerSlug = slug.toLowerCase();
      const lowerName = (raw.displayName ?? "").toLowerCase();
      const matched = [...options.allowedIds].some((allowed) => {
        const needle = allowed.toLowerCase();
        return lowerSlug === needle || lowerSlug.includes(needle) || lowerName.includes(needle);
      });
      if (!matched) continue;
    }

    const name = cleanDisplayName(raw, slug);
    const resourceName = (raw.name?.trim() || slug).slice(0, 512);
    const urls = extractCandidateUrls(raw);
    const defaultOffTools = classifyDefaultOffTools(
      (raw.tools ?? [])
        .filter((t): t is NonNullable<typeof t> & { name: string } => typeof t?.name === "string")
        .map((t) => ({
          name: t.name,
          readOnly: t.annotations?.readOnlyHint,
          destructive: t.annotations?.destructiveHint,
        })),
    ).slice(0, 256);
    const toolCount = Array.isArray(raw.tools) ? raw.tools.length : undefined;

    const known = classifyKnownService(raw, slug, urls);
    if (known?.kind === "builtin") {
      results.push({
        id: slug,
        name,
        resourceName,
        runs: null,
        authMode: "none",
        status: "builtin",
        statusReason: known.reason,
        defaultOffTools,
        ...(toolCount !== undefined ? { toolCount } : {}),
      });
      continue;
    }

    let mappedUrl: string | null = null;
    let authMode: AgentRegistryAuthMode = "none";
    let scopes: string[] | undefined;
    let quotaProject: string | undefined;

    if (known?.kind === "direct") {
      mappedUrl = known.runs;
      authMode = known.authMode;
      scopes = known.scopes;
      if (known.usesQuotaProject) quotaProject = options.quotaProject;
    } else {
      mappedUrl = selectPreferredUrl(urls, options.location);
      if (!mappedUrl) {
        const internalOnly = urls.some((url) => isInternalDataConnectorUrl(url));
        const statusReason = internalOnly
          ? // i18n-exempt: diagnostic status reason surfaced in preview
            "Internal Discovery Engine connector URL cannot be called standalone"
          : // i18n-exempt: diagnostic status reason surfaced in preview
            "No usable HTTPS MCP endpoint listed";
        results.push({
          id: slug,
          name,
          resourceName,
          runs: null,
          authMode: "none",
          status: "unsupported-internal",
          statusReason,
          defaultOffTools,
          ...(toolCount !== undefined ? { toolCount } : {}),
        });
        continue;
      }
      const classified = await classifyEndpointAuth(
        mappedUrl,
        options.quotaProject,
        probe,
        fetchImpl,
      );
      authMode = classified.authMode;
      scopes = classified.scopes;
      quotaProject = classified.quotaProject;
    }

    const normalizedUrl = normalizeEndpointUrl(mappedUrl);
    if (seenUrls.has(normalizedUrl)) continue;
    seenUrls.add(normalizedUrl);

    const status: AgentRegistryServerStatus = existing.has(normalizedUrl)
      ? "already-connected"
      : "ready";

    results.push({
      id: slug,
      name,
      resourceName,
      runs: mappedUrl,
      authMode,
      ...(scopes && scopes.length > 0 ? { scopes: scopes.slice(0, 64) } : {}),
      ...(quotaProject ? { quotaProject } : {}),
      status,
      ...(status === "already-connected"
        ? {
            // i18n-exempt: diagnostic status reason surfaced in preview
            statusReason: "Already connected",
          }
        : {}),
      defaultOffTools,
      ...(toolCount !== undefined ? { toolCount } : {}),
    });
  }

  return results;
}

async function fetchEngineConnectorIds(options: {
  project: string;
  location: string;
  engine: string;
  quotaProject: string;
  accessToken: string;
  fetchImpl: AgentRegistryFetch;
}): Promise<Set<string>> {
  const url = `${DISCOVERY_ENGINE_ORIGIN}/v1alpha/projects/${encodeURIComponent(options.project)}/locations/${encodeURIComponent(options.location)}/collections/default_collection/engines/${encodeURIComponent(options.engine)}`;
  const resp = await options.fetchImpl(url, {
    method: "GET",
    headers: {
      // i18n-exempt: HTTP Authorization header value
      Authorization: `Bearer ${options.accessToken}`,
      "x-goog-user-project": options.quotaProject,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!resp.ok) {
    throw new Error(
      // i18n-exempt: provider error string matching mcpIntegration's own English error messages
      `Discovery Engine returned HTTP ${resp.status} for engine "${options.engine}".`,
    );
  }
  const body = (await resp.json().catch(() => ({}))) as {
    dataStoreIds?: unknown;
  };
  const ids = new Set<string>();
  if (Array.isArray(body.dataStoreIds)) {
    for (const id of body.dataStoreIds) {
      if (typeof id === "string" && id.trim()) ids.add(id.trim());
    }
  }
  return ids;
}

/**
 * Queries Vertex AI Agent Registry (and optionally a Discovery Engine app to
 * filter to its attached connectors) and returns normalized MCP server rows
 * ready for Settings preview and sync.
 */
export async function discoverAgentRegistryServers(
  input: AgentRegistryDiscoverInput,
  options: {
    env: () => NodeJS.ProcessEnv;
    existingRuns?: ReadonlySet<string>;
    accessToken?: string;
    mintAccessToken?: GcloudAccessTokenMinter;
    fetchImpl?: AgentRegistryFetch;
  },
): Promise<AgentRegistryDiscoverResult> {
  const location = input.location ?? "global";
  const quotaProject = input.quotaProject ?? input.project;
  const fetchImpl = options.fetchImpl ?? fetch;
  const accessToken =
    options.accessToken ??
    (await (options.mintAccessToken ?? mintGcloudAccessToken)({ env: options.env() }));

  let allowedIds: Set<string> | undefined;
  if (input.engine) {
    allowedIds = await fetchEngineConnectorIds({
      project: input.project,
      location,
      engine: input.engine,
      quotaProject,
      accessToken,
      fetchImpl,
    });
  }

  const rawServers: RawAgentRegistryServer[] = [];
  const seenPageTokens = new Set<string>();
  let pageToken: string | undefined;
  while (true) {
    const query = pageToken ? `?pageToken=${encodeURIComponent(pageToken)}` : "";
    const url = `${AGENT_REGISTRY_ORIGIN}/v1alpha/projects/${encodeURIComponent(input.project)}/locations/${encodeURIComponent(location)}/mcpServers${query}`;
    const resp = await fetchImpl(url, {
      method: "GET",
      headers: {
        // i18n-exempt: HTTP Authorization header value
        Authorization: `Bearer ${accessToken}`,
        "x-goog-user-project": quotaProject,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!resp.ok) {
      throw new Error(
        // i18n-exempt: provider error string matching mcpIntegration's own English error messages
        `Agent Registry returned HTTP ${resp.status} for project "${input.project}" (${location}).`,
      );
    }
    const body = (await resp.json().catch(() => ({}))) as {
      mcpServers?: RawAgentRegistryServer[];
      nextPageToken?: string;
    };
    if (Array.isArray(body.mcpServers)) rawServers.push(...body.mcpServers);
    if (!body.nextPageToken || seenPageTokens.has(body.nextPageToken)) break;
    seenPageTokens.add(body.nextPageToken);
    pageToken = body.nextPageToken;
  }

  const servers = await normalizeAgentRegistryServers({
    rawServers,
    location,
    quotaProject,
    existingRuns: options.existingRuns,
    allowedIds,
    probe: input.probe,
    fetchImpl,
  });

  return {
    project: input.project,
    location,
    ...(input.engine ? { engine: input.engine } : {}),
    servers,
  };
}
