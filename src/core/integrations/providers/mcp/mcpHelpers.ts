import { extractWWWAuthenticateParams, SdkError, SdkErrorCode } from "@modelcontextprotocol/client";
import type { McpServerFacts } from "@shared/mcpPolicy";
import type { UseState } from "../../../secrets/requests";
import type { IntegrationConnection } from "../../binding";
import type { HeldReason } from "../../heldWords";
import type { IntegrationKeys } from "../../secrets";
import { type McpRuns, parseRuns } from "./runs";
import type { McpChallenge } from "./signIn";
import type { McpSavedServer } from "./store";

/** Where a saved line runs, for its row's line; a line that cannot be read names nowhere. */
export function runsAtOf(line: string): Pick<IntegrationConnection, "runsAt"> {
  try {
    const runs = parseRuns(line);
    if (runs.kind === "program") return { runsAt: { kind: "program" } };
    return { runsAt: { kind: "address", host: new URL(runs.url).host } };
  } catch {
    return {};
  }
}

/**
 * The library's verdict on a probe that heard no answer with its own id
 * within `wait`; a later request's timeout carries the 60 s default instead.
 */
export function isProbeTimeout(error: unknown, wait: number): boolean {
  if (!SdkError.isInstance(error) || error.code !== SdkErrorCode.RequestTimeout) return false;
  const data = error.data as { timeout?: unknown } | undefined;
  return data?.timeout === wait;
}

export function isAddress(line: string): boolean {
  try {
    return parseRuns(line).kind === "address";
  } catch {
    return false;
  }
}

/** What a server's 401 said about its sign-in (RFC 9728 §5.1). */
export function challengeOf(response: Response): McpChallenge {
  const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(response);
  return { ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}), ...(scope ? { scope } : {}) };
}

/** Every kept key's reference the lines name; undefined when a line cannot be read, since it might name any. */
export function namedRefs(
  servers: readonly Pick<McpSavedServer, "runs">[],
): Set<string> | undefined {
  const named = new Set<string>();
  for (const server of servers) {
    let runs: McpRuns;
    try {
      runs = parseRuns(server.runs);
    } catch {
      return undefined;
    }
    if (runs.kind === "program") for (const ref of Object.values(runs.keys)) named.add(ref);
  }
  return named;
}

export function keptWords(state: UseState, name: string, keys: IntegrationKeys): string {
  switch (state) {
    case "denied":
      // i18n-exempt: moved verbatim from mcpIntegration.ts provider error strings
      return `You did not allow ${name} its keys, so it did not start.`;
    case "cancelled":
      // i18n-exempt: moved verbatim from mcpIntegration.ts provider error strings
      return `${name} did not start: its start was cancelled before it had its keys.`;
    case "expired":
      // i18n-exempt: moved verbatim from mcpIntegration.ts provider error strings
      return `${name} did not start: nobody answered whether it may have its keys.`;
    case "unavailable":
      return keys.shown()
        ? // i18n-exempt: moved verbatim from mcpIntegration.ts provider error strings
          `${name} could not get its keys: Secrets is locked, or a key is no longer there. Unlock Secrets in Settings → Secrets, or remove ${name} and add it again.`
        : // i18n-exempt: moved verbatim from mcpIntegration.ts provider error strings
          `${name} keeps its keys in Secrets, which this computer does not offer, so it cannot start here.`;
    default:
      // i18n-exempt: moved verbatim from mcpIntegration.ts provider error strings
      return `${name} did not start: a key or your decisions changed while it waited. Try again.`;
  }
}

/**
 * An id for a new server from its name: `mcp-` and the name's words, never
 * one in use or one `claim` refuses.
 */
export function freeId(
  name: string,
  servers: readonly McpSavedServer[],
  claim: (id: string) => boolean = () => true,
): string {
  const words =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 36)
      .replace(/-+$/, "") || "server";
  const base = `mcp-${words}`;
  const taken = new Set(servers.map((server) => server.id));
  let id = base;
  for (let count = 2; taken.has(id) || !claim(id); count++) id = `${base}-${count}`;
  return id;
}

export const withHeld = (held: HeldReason | undefined) =>
  held === "server-policy" ? { blocked: true as const } : held ? { held } : {};

export const withFacts = (mcpServer: McpServerFacts | undefined) =>
  mcpServer ? { mcpServer } : {};
