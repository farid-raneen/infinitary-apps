import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hostPlatform } from "../platform";
import type { SessionSpec } from "../session/session";
import type { AcpToolServer } from "./acpToolServer";
import { ANTIGRAVITY_WORDS } from "./antigravityWords";

/** The custom agent the first mate's seat runs as, inside the seat's own folder. */
export const ANTIGRAVITY_SEAT_AGENT = "infinitary-firstmate";

/**
 * Writes the seat's own folder for the program (`--gemini-dir`): the custom
 * agent, whose system prompt is the seat's base prompt and which leaves out
 * the program's own tools and the person's customizations, and the config
 * naming the app's tool server with its key and every tool loaded up front.
 * Rewritten at every start: the key is the session's own. Never writes crew
 * hooks (`crewHooks` belongs to `antigravityCrewHome` alone).
 */
export async function writeAntigravitySeatHome(
  home: string | undefined,
  toolServer: AcpToolServer,
  spec: SessionSpec,
): Promise<string> {
  if (!home) throw new Error(ANTIGRAVITY_WORDS.noOneShot);
  const address = await toolServer.start();
  toolServer.takeListed();
  // The app's tools run only inside a turn of an admitted seat (`prompt`).
  toolServer.hold(true);
  const agentDir = join(home, "config", "agents", ANTIGRAVITY_SEAT_AGENT);
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  if (hostPlatform() !== "win32") await chmod(home, 0o700);
  // i18n-exempt: the program's agent file, read by the program
  const agent = `---\nname: ${ANTIGRAVITY_SEAT_AGENT}\ndescription: Infinitary's first mate.\nexcludeDefaultComponents: true\ninheritCustomizations: false\ninheritMcp: true\n---\n${spec.instructions.base}\n`;
  await writeFile(join(agentDir, "agent.md"), agent, { mode: 0o600 });
  const config = join(home, "config", "mcp_config.json");
  const server = {
    serverUrl: address.url,
    headers: Object.fromEntries(address.headers.map((header) => [header.name, header.value])),
    tools: Object.fromEntries(spec.tools.map((tool) => [tool.name, { eager: true }])),
  };
  await writeFile(
    config,
    `${JSON.stringify({ mcpServers: { [address.name]: server } }, null, 2)}\n`,
    {
      mode: 0o600,
    },
  );
  if (hostPlatform() !== "win32") await chmod(config, 0o600);
  return home;
}

/**
 * A crewmate's own folder for the program (`--gemini-dir`), beside its
 * record and shared by the task's sessions, never the person's own
 * Antigravity folder: the program loads the rules, skills, hooks and MCP
 * servers it finds there, which nothing in `agy acp` turns off, and their
 * tools and skills share its 20,000-token budget with the app's own, so a
 * person's skills could make it cut one of the app's tools. For a folder
 * account, `antigravity-cli` stays a real directory inside this folder so
 * each task keeps its own `agy` conversations (`conversations/`, `brain/`),
 * and only `antigravity-cli/antigravity-oauth-token` links to the account's
 * token file (symlink on POSIX, hard link on Windows) without copying it.
 */
export async function antigravityCrewHome(recordDir: string): Promise<string> {
  const home = join(recordDir, "antigravity");
  await mkdir(home, { recursive: true, mode: 0o700 });
  await chmod(home, 0o700);
  return home;
}
