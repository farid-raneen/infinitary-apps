import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gcpServiceAccountSchema } from "@shared/agentRegistry";
import { forgeSignInStateSchema } from "@shared/forges";
import { z } from "zod";

/**
 * The MCP servers the person added (docs/integrations.md, "Where it
 * lives"): `userData/integrations/mcp.json` (0600 in the integrations'
 * 0700 folder) - each server's name, what it runs, and the tools and
 * resources it listed when it last answered, so its row shows them with no
 * program running - and `NO_RESOURCES_FILE` beside it. The MCP binding
 * writes them, only as the integrations service adds, removes or uses a
 * server.
 */

const MCP_FILE = "mcp.json";
/**
 * The servers that declare resources but list none now (`noResources`), by
 * id: a file of its own, as the sign-ins are, so a build that does not know
 * the mark still reads `mcp.json` whole and keeps every server and its yeses.
 * It is there only while some server carries the mark.
 */
const NO_RESOURCES_FILE = "mcp-no-resources.json";
const noResourcesSchema = z.object({ servers: z.array(z.string().min(1).max(48)) }).strict();

const toolSchema = z
  .object({
    /** The server's own name for the tool, which a call sends. */
    tool: z.string().min(1),
    /** The action's name here: the tool's, in lowercase words joined by underscores. */
    action: z.string().min(1).max(48),
    title: z.string().optional(),
    description: z.string().optional(),
    /** The server marked it read-only (`readOnlyHint`): it changes nothing. */
    readOnly: z.boolean(),
    /** Its input as the server declared it. */
    schema: z.record(z.string(), z.unknown()),
  })
  .strict();
export type McpSavedTool = z.infer<typeof toolSchema>;

const resourceSchema = z
  .object({ uri: z.string().min(1), name: z.string(), title: z.string().optional() })
  .strict();
export type McpSavedResource = z.infer<typeof resourceSchema>;

const serverSchema = z
  .object({
    id: z.string().min(1).max(48),
    name: z.string().min(1).max(64),
    runs: z.string().min(1).max(2048),
    /** An address's network class, read when it was added and held on every request. */
    network: z.enum(["public", "private", "local"]).optional(),
    health: forgeSignInStateSchema,
    tools: z.array(toolSchema),
    resources: z.array(resourceSchema),
    /** The server tells when a resource changes (`resources.subscribe`). */
    subscribe: z.boolean(),
  })
  .strict();
export type McpSavedServer = z.infer<typeof serverSchema> & {
  /**
   * The server declares resources but lists none now, so its read of a
   * resource stays; absent whenever it lists one or declares none. Kept in
   * `NO_RESOURCES_FILE`, never in `mcp.json`.
   */
  noResources?: true;
};

const fileSchema = z.object({ servers: z.array(serverSchema) }).strict();

export class McpServerStore {
  constructor(readonly root: string) {}

  /**
   * Every server, none when there is no file yet, or undefined, with a
   * warning, when the file is there but cannot be read whole - damaged, or
   * written by a build that saves what this one does not know - so nothing
   * is decided from what it seems not to hold.
   */
  read(): McpSavedServer[] | undefined {
    let raw: string;
    try {
      raw = readFileSync(join(this.root, MCP_FILE), "utf8");
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined;
    }
    let servers: McpSavedServer[];
    try {
      servers = fileSchema.parse(JSON.parse(raw)).servers;
    } catch {
      console.warn("[integrations] the MCP servers file could not be read; showing none");
      return undefined;
    }
    const marked = this.readNoResources();
    return servers.map((server) =>
      marked.has(server.id) ? { ...server, noResources: true } : server,
    );
  }

  /**
   * A missing or unreadable mark file marks none: such a server then lacks
   * its read of a resource until its next listing, which marks it again;
   * reconciling forgets that action's Always allow, and its next read asks
   * once.
   */
  private readNoResources(): Set<string> {
    try {
      const raw = readFileSync(join(this.root, NO_RESOURCES_FILE), "utf8");
      return new Set(noResourcesSchema.parse(JSON.parse(raw)).servers);
    } catch {
      return new Set();
    }
  }

  /**
   * Write `mcp.json` whole, then the mark file (or remove it when nothing is
   * marked), each never readable by anyone else even mid-write. The two are
   * not written as one: a stop between them leaves an earlier mark file,
   * which the next listing writes again.
   */
  write(servers: readonly McpSavedServer[]): void {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const marked = servers.filter((server) => server.noResources).map((server) => server.id);
    const kept = servers.map(({ noResources: _mark, ...server }) => server);
    this.writeWhole(MCP_FILE, { servers: kept });
    if (marked.length > 0) this.writeWhole(NO_RESOURCES_FILE, { servers: marked });
    else rmSync(join(this.root, NO_RESOURCES_FILE), { force: true });
  }

  private writeWhole(name: string, value: unknown): void {
    const file = join(this.root, name);
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    renameSync(temp, file);
  }
}

/**
 * The sign-ins of servers that ask for one (docs/integrations.md, "MCP
 * servers that sign in"): one file beside `mcp.json`, `mcp-sign-ins.json`
 * (0600), by server id - where the server's sign-in lives, the client it
 * registered there, and which Secrets entries keep its keys. No key is
 * here: the lasting key, and a client's own key where the sign-in gave
 * one, live in Secrets, and the access key only in the app's memory. It is
 * a file of its own so a build without sign-ins still reads `mcp.json` and
 * lists the server. The MCP binding is its one writer.
 */

const SIGN_INS_FILE = "mcp-sign-ins.json";
/**
 * The sign-ins made with an app the person registered (`ownApp`), by server
 * id: a file of its own, as `NO_RESOURCES_FILE` is, so a build that does not
 * know the mark still reads `SIGN_INS_FILE` whole and renews every sign-in.
 * A missing or unreadable mark file marks none, and Sign in again then looks
 * for an app the server registers itself.
 */
const OWN_APPS_FILE = "mcp-sign-in-apps.json";
const ownAppsSchema = z.object({ servers: z.array(z.string().min(1).max(48)) }).strict();

/**
 * The longest scope this file keeps. An older build rejects the whole file
 * when a scope is longer, so this build never writes one past it, and a
 * longer scope already in the file is left out on read rather than failing
 * the record.
 */
const SCOPE_MAX = 2048;

const signInSchema = z
  .object({
    /** The server's id in `mcp.json`. */
    id: z.string().min(1).max(48),
    /** The sign-in's own address (its issuer), from the server's documents. */
    issuer: z.string().min(1).max(2048),
    /** What the keys are for (RFC 8707), when the server named it. */
    resource: z.string().min(1).max(2048).optional(),
    /** Where a key is renewed. */
    token: z.string().min(1).max(2048),
    /** Where a key is revoked, when the sign-in offers it. */
    revoke: z.string().min(1).max(2048).optional(),
    /** The client Infinitary registered there for this sign-in. */
    clientId: z.string().min(1).max(1024),
    /** How the client shows itself when it renews: by its id alone, or with its own key. */
    clientAuth: z.enum(["none", "client_secret_post", "client_secret_basic"]),
    /** The Secrets reference of the client's own key, when it has one. */
    clientKey: z.string().min(1).max(64).optional(),
    /** The Secrets reference of the lasting key; none when the sign-in gave none. */
    key: z.string().min(1).max(64).optional(),
    scope: z.string().max(SCOPE_MAX).optional(),
    signedInAt: z.number(),
  })
  .strict();
export type McpSavedSignIn = z.infer<typeof signInSchema> & {
  /**
   * Made with an app the person registered there, whose id is `clientId`
   * and whose secret, if any, is `clientKey`: Sign in again uses it again.
   * Kept in `OWN_APPS_FILE`, never in `SIGN_INS_FILE`.
   */
  ownApp?: true;
};

const UNREADABLE = "[integrations] the MCP sign-ins file could not be read; using none";

function withoutOverlongScope(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  if (typeof record.scope !== "string" || record.scope.length <= SCOPE_MAX) return value;
  const { scope: _over, ...rest } = record;
  return rest;
}

function storedSignIn(signIn: Omit<McpSavedSignIn, "ownApp">): Omit<McpSavedSignIn, "ownApp"> {
  if (signIn.scope === undefined || signIn.scope.length <= SCOPE_MAX) return signIn;
  const { scope: _over, ...rest } = signIn;
  return rest;
}

function skippedId(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  const id = (value as { id?: unknown }).id;
  // i18n-exempt: part of a log line, never shown to a person
  return typeof id === "string" && id.length > 0 && id.length <= 48 ? ` for ${id}` : "";
}

export class McpSignInStore {
  /**
   * Records this build does not understand (a key it does not know), kept
   * to write back unchanged. A file of only such records is not read as
   * empty, so a newer build's sign-ins are not replaced for seeming absent.
   */
  private unread: unknown[] = [];

  constructor(readonly root: string) {}

  /**
   * Every sign-in this build can use, none when there is no file yet, or
   * undefined, with a warning, when the file is not a list of sign-ins.
   * One record that does not fit costs only that server; a scope longer
   * than `SCOPE_MAX` is left out and the record is kept.
   */
  read(): McpSavedSignIn[] | undefined {
    this.unread = [];
    let raw: string;
    try {
      raw = readFileSync(join(this.root, SIGN_INS_FILE), "utf8");
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      console.warn(UNREADABLE);
      return undefined;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      console.warn(UNREADABLE);
      return undefined;
    }
    const file = parsed as Record<string, unknown>;
    if (Object.keys(file).some((key) => key !== "signIns") || !Array.isArray(file.signIns)) {
      console.warn(UNREADABLE);
      return undefined;
    }
    const kept: McpSavedSignIn[] = [];
    for (const item of file.signIns) {
      const result = signInSchema.safeParse(withoutOverlongScope(item));
      if (result.success) {
        kept.push(result.data);
        continue;
      }
      // A key this build does not know: leave the record for a newer build.
      if (result.error.issues.some((issue) => issue.code === "unrecognized_keys"))
        this.unread.push(item);
      else
        console.warn(
          `[integrations] one MCP sign-in${skippedId(item)} could not be read; that server alone has no sign-in`,
        );
    }
    if (kept.length === 0 && this.unread.length > 0) {
      console.warn(UNREADABLE);
      return undefined;
    }
    const marked = this.readOwnApps();
    return kept.map((signIn) => (marked.has(signIn.id) ? { ...signIn, ownApp: true } : signIn));
  }

  private readOwnApps(): Set<string> {
    try {
      const raw = readFileSync(join(this.root, OWN_APPS_FILE), "utf8");
      return new Set(ownAppsSchema.parse(JSON.parse(raw)).servers);
    } catch {
      return new Set();
    }
  }

  /**
   * The sign-ins first, then the mark file (or its removal when none is
   * marked), as `McpServerStore.write` does: a stop between them leaves the
   * earlier mark file, which the next write replaces.
   */
  write(signIns: readonly McpSavedSignIn[]): void {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const marked = signIns.filter((signIn) => signIn.ownApp).map((signIn) => signIn.id);
    this.writeWhole(SIGN_INS_FILE, {
      signIns: [
        ...signIns.map(({ ownApp: _mark, ...signIn }) => storedSignIn(signIn)),
        ...this.unread,
      ],
    });
    if (marked.length > 0) this.writeWhole(OWN_APPS_FILE, { servers: marked });
    else rmSync(join(this.root, OWN_APPS_FILE), { force: true });
  }

  private writeWhole(name: string, value: unknown): void {
    const file = join(this.root, name);
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    renameSync(temp, file);
  }
}

/**
 * Per-server Google auth settings (`google-oauth` or `gcloud-id-token`), kept
 * in a sidecar file (`mcp-google-auth.json`, 0600) beside `mcp.json` so older
 * builds still read `mcp.json` untouched. Holds no secrets: OAuth refresh
 * tokens and client secrets live in Secrets, and OIDC ID tokens live only in
 * memory.
 */
const GOOGLE_AUTH_FILE = "mcp-google-auth.json";

/**
 * A Google Cloud quota/billing project identifier sent as `x-goog-user-project`
 * (a project ID or project number). Restricted to safe token characters so no
 * header injection can reach the transport.
 */
export const gcpQuotaProjectSchema = z.string().regex(
  /^[a-z0-9][a-z0-9-]{0,62}$/,
  // i18n-exempt: internal schema validation message, matching integrationActionNameSchema
  "a Google Cloud quota project uses lowercase letters, digits and dashes",
);

export const googleOAuthModeSchema = z
  .object({
    mode: z.literal("google-oauth"),
    /** OAuth scopes to request for this server; overrides discovered scopes when set. */
    scopes: z.array(z.string().trim().min(1).max(512)).min(1).max(64).optional(),
    /** Optional Google Cloud quota project sent as `x-goog-user-project`. */
    quotaProject: gcpQuotaProjectSchema.optional(),
  })
  .strict();

const UNSAFE_AUDIENCE_CHARS = /[\s"'`&|<>^%!;\r\n]/;

/**
 * Target audience for a Cloud Run OIDC ID token: must be an `https:` URL free
 * of whitespace, quotes, control characters, and Windows cmd.exe metacharacters.
 */
export const gcloudAudienceSchema = z
  .string()
  .url()
  .max(2048)
  .refine(
    (value) => {
      try {
        return new URL(value).protocol === "https:" && !UNSAFE_AUDIENCE_CHARS.test(value);
      } catch {
        return false;
      }
    },
    // i18n-exempt: internal schema validation message
    "an OIDC audience must be an https URL without whitespace, quotes or shell metacharacters",
  );

export const gcloudIdTokenModeSchema = z
  .object({
    mode: z.literal("gcloud-id-token"),
    /**
     * Optional target audience passed as `--audiences=<audience>` (for
     * service accounts or impersonated service accounts); omitted for bare
     * user credentials, where `gcloud` rejects `--audiences`.
     */
    audience: gcloudAudienceSchema.optional(),
    /**
     * Optional Google Cloud service account email passed as
     * `--impersonate-service-account=<email>` when minting the OIDC ID token.
     */
    impersonateServiceAccount: gcpServiceAccountSchema.optional(),
    /** Optional Google Cloud quota project sent as `x-goog-user-project`. */
    quotaProject: gcpQuotaProjectSchema.optional(),
  })
  .strict();

export const mcpGoogleAuthInputSchema = z.discriminatedUnion("mode", [
  googleOAuthModeSchema,
  gcloudIdTokenModeSchema,
]);
export type McpGoogleAuthInput = z.infer<typeof mcpGoogleAuthInputSchema>;

const KNOWN_GOOGLE_AUTH_MODES = new Set(["google-oauth", "gcloud-id-token"]);

const googleAuthSchema = z.discriminatedUnion("mode", [
  googleOAuthModeSchema.extend({ id: z.string().min(1).max(48) }).strict(),
  gcloudIdTokenModeSchema.extend({ id: z.string().min(1).max(48) }).strict(),
]);
export type McpSavedGoogleAuth = z.infer<typeof googleAuthSchema>;

const UNREADABLE_GOOGLE_AUTH =
  "[integrations] the MCP Google auth file could not be read; using none";

function isUnknownFutureMode(item: unknown): boolean {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const mode = (item as { mode?: unknown }).mode;
  return typeof mode === "string" && mode.length > 0 && !KNOWN_GOOGLE_AUTH_MODES.has(mode);
}

export class McpGoogleAuthStore {
  private unread: unknown[] = [];

  constructor(readonly root: string) {}

  read(): McpSavedGoogleAuth[] | undefined {
    this.unread = [];
    let raw: string;
    try {
      raw = readFileSync(join(this.root, GOOGLE_AUTH_FILE), "utf8");
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      console.warn(UNREADABLE_GOOGLE_AUTH);
      return undefined;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      console.warn(UNREADABLE_GOOGLE_AUTH);
      return undefined;
    }
    const file = parsed as Record<string, unknown>;
    if (Object.keys(file).some((key) => key !== "servers") || !Array.isArray(file.servers)) {
      console.warn(UNREADABLE_GOOGLE_AUTH);
      return undefined;
    }
    const kept: McpSavedGoogleAuth[] = [];
    for (const item of file.servers) {
      const result = googleAuthSchema.safeParse(item);
      if (result.success) {
        kept.push(result.data);
        continue;
      }
      if (
        isUnknownFutureMode(item) ||
        result.error.issues.some((issue) => issue.code === "unrecognized_keys")
      )
        this.unread.push(item);
      else
        console.warn(
          `[integrations] one MCP Google auth entry${skippedId(item)} could not be read; ignoring it`,
        );
    }
    if (kept.length === 0 && this.unread.length > 0) {
      console.warn(UNREADABLE_GOOGLE_AUTH);
      return undefined;
    }
    return kept;
  }

  write(entries: readonly McpSavedGoogleAuth[]): void {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const all = [...entries, ...this.unread];
    if (all.length === 0) {
      rmSync(join(this.root, GOOGLE_AUTH_FILE), { force: true });
      return;
    }
    const file = join(this.root, GOOGLE_AUTH_FILE);
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify({ servers: all })}\n`, { mode: 0o600 });
    renameSync(temp, file);
  }
}
