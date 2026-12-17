import type {
  AgentRegistryAuthMode,
  AgentRegistryDiscoveredServer,
  AgentRegistryDiscoverResult,
  AgentRegistryServerStatus,
  AgentRegistrySyncResult,
} from "@shared/agentRegistry";
import { formatNumber } from "@shared/i18n/format";
import * as m from "@shared/i18n/messages.generated";
import { INTEGRATIONS_MCP_WORDS, mcpOwnAppReturn } from "@shared/integrations";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { useCopyCode } from "../accounts/CopyCode";
import { Badge, Button, Input } from "../design";

/**
 * Settings -> Integrations' Vertex AI Agent Registry discovery and sync panel
 * (docs/integrations.md, "Vertex AI Agent Registry").
 *
 * Lets the person enter any Google Cloud project ID, location, optional
 * Discovery Engine app ID, and optional quota project, preview discovered MCP
 * servers with their mapped endpoints and auth modes, and sync selected rows
 * with destructive/live-send tools turned Off by default.
 */

// i18n-exempt: example Google Cloud project ID and location identifiers
const PROJECT_PLACEHOLDER = "my-gcp-project";
// i18n-exempt: Google Cloud global location identifier
const DEFAULT_LOCATION = "global";
// i18n-exempt: example Google Cloud service account email
const SERVICE_ACCOUNT_PLACEHOLDER = "invoker@my-gcp-project.iam.gserviceaccount.com";

function authModeLabel(mode: AgentRegistryAuthMode): string {
  switch (mode) {
    case "google-oauth":
      return m.integrationsAgentRegistryAuthGoogleOAuth();
    case "gcloud-id-token":
      return m.integrationsAgentRegistryAuthGcloudIdToken();
    default:
      return m.integrationsAgentRegistryAuthStandard();
  }
}

function statusLabel(status: AgentRegistryServerStatus): string {
  switch (status) {
    case "ready":
      return m.integrationsAgentRegistryStatusReady();
    case "already-connected":
      return m.integrationsAgentRegistryStatusConnected();
    case "builtin":
      return m.integrationsAgentRegistryStatusBuiltin();
    case "unsupported-internal":
      return m.integrationsAgentRegistryStatusInternal();
  }
}

export function AgentRegistrySync({
  onSynced,
  onCancel,
}: {
  onSynced: (result: AgentRegistrySyncResult) => void;
  onCancel: () => void;
}) {
  const ids = useId();
  const box = useRef<HTMLElement>(null);
  const [project, setProject] = useState("");
  const [location, setLocation] = useState(DEFAULT_LOCATION);
  const [engine, setEngine] = useState("");
  const [quotaProject, setQuotaProject] = useState("");
  const [discovering, setDiscovering] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [problem, setProblem] = useState("");
  const [discovered, setDiscovered] = useState<AgentRegistryDiscoverResult | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [defaultOffDestructive, setDefaultOffDestructive] = useState(true);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [impersonateServiceAccount, setImpersonateServiceAccount] = useState("");
  const [syncResult, setSyncResult] = useState<AgentRegistrySyncResult | null>(null);

  const returnAddress = mcpOwnAppReturn();
  const copying = useCopyCode(returnAddress, true, { copied: m.integrationsMcpOwnAppCopied() });

  useEffect(() => {
    box.current?.focus();
  }, []);

  const canDiscover = project.trim() !== "" && location.trim() !== "" && !discovering && !syncing;

  const discover = async (event: FormEvent) => {
    event.preventDefault();
    if (!canDiscover) return;
    setDiscovering(true);
    setProblem("");
    setSyncResult(null);
    try {
      const result = await window.infinitary.integrations.discoverAgentRegistry({
        project: project.trim(),
        location: location.trim(),
        ...(engine.trim() ? { engine: engine.trim() } : {}),
        ...(quotaProject.trim() ? { quotaProject: quotaProject.trim() } : {}),
      });
      setDiscovered(result);
      setSelected(new Set());
    } catch (caught) {
      setProblem(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setDiscovering(false);
    }
  };

  const toggleServer = (id: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectedServers: AgentRegistryDiscoveredServer[] = discovered
    ? discovered.servers.filter(
        (server) => server.status === "ready" && server.runs !== null && selected.has(server.id),
      )
    : [];

  const needsGoogleOAuth = selectedServers.some((server) => server.authMode === "google-oauth");
  const needsCloudRunIam = selectedServers.some((server) => server.authMode === "gcloud-id-token");
  const canSync =
    selectedServers.length > 0 &&
    !syncing &&
    !discovering &&
    (!needsGoogleOAuth || clientId.trim() !== "");

  const sync = async () => {
    if (!canSync) return;
    setSyncing(true);
    setProblem("");
    const trimmedSa = impersonateServiceAccount.trim();
    try {
      const result = await window.infinitary.integrations.syncAgentRegistry({
        servers: selectedServers.map((server) => ({
          name: server.name,
          runs: server.runs as string,
          authMode: server.authMode,
          ...(server.scopes && server.scopes.length > 0 ? { scopes: server.scopes } : {}),
          ...(server.quotaProject ? { quotaProject: server.quotaProject } : {}),
          ...(server.authMode === "gcloud-id-token" && trimmedSa
            ? { impersonateServiceAccount: trimmedSa }
            : {}),
          ...(defaultOffDestructive && server.defaultOffTools.length > 0
            ? { offActions: server.defaultOffTools }
            : {}),
        })),
        signIn: needsGoogleOAuth,
        ...(needsGoogleOAuth && clientId.trim()
          ? {
              app: {
                clientId: clientId.trim(),
                ...(clientSecret ? { clientSecret } : {}),
              },
            }
          : {}),
        defaultOffDestructive,
      });
      setSyncResult(result);
      if (result.added.length > 0) {
        const addedNames = new Set(result.added.map((entry) => entry.name));
        setDiscovered((current) =>
          current
            ? {
                ...current,
                servers: current.servers.map((server) =>
                  addedNames.has(server.name)
                    ? { ...server, status: "already-connected" as const }
                    : server,
                ),
              }
            : current,
        );
        setSelected((current) => {
          if (!discovered) return current;
          const next = new Set(current);
          for (const server of discovered.servers) {
            if (addedNames.has(server.name)) next.delete(server.id);
          }
          return next;
        });
      }
      onSynced(result);
    } catch (caught) {
      setProblem(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSyncing(false);
    }
  };

  return (
    <section
      ref={box}
      tabIndex={-1}
      className="fm-connect-aside fm-forges-aside"
      data-integration-agent-registry-panel=""
      aria-labelledby={`${ids}-title`}
    >
      <div className="fm-integrations-notice">
        <div id={`${ids}-title`} className="fm-integrations-notice-title">
          {m.integrationsAgentRegistryTitle()}
        </div>
        <p className="fm-integrations-notice-lead">{m.integrationsAgentRegistryLead()}</p>
        <form
          onSubmit={(event) => void discover(event)}
          style={{ display: "grid", gap: "var(--space-2)" }}
        >
          <div className="fm-forges-field">
            <label htmlFor={`${ids}-project`}>{m.integrationsAgentRegistryProject()}</label>
            <Input
              mono
              id={`${ids}-project`}
              value={project}
              placeholder={PROJECT_PLACEHOLDER}
              autoComplete="off"
              spellCheck={false}
              disabled={discovering || syncing}
              data-agent-registry-project=""
              onChange={(event) => setProject(event.target.value)}
            />
          </div>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 1fr",
              gap: "var(--space-2)",
            }}
          >
            <div className="fm-forges-field">
              <label htmlFor={`${ids}-location`}>{m.integrationsAgentRegistryLocation()}</label>
              <Input
                mono
                id={`${ids}-location`}
                value={location}
                placeholder={DEFAULT_LOCATION}
                autoComplete="off"
                spellCheck={false}
                disabled={discovering || syncing}
                data-agent-registry-location=""
                onChange={(event) => setLocation(event.target.value)}
              />
            </div>
            <div className="fm-forges-field">
              <label htmlFor={`${ids}-quota`}>{m.integrationsAgentRegistryQuotaProject()}</label>
              <Input
                mono
                id={`${ids}-quota`}
                value={quotaProject}
                placeholder={project.trim() || PROJECT_PLACEHOLDER}
                autoComplete="off"
                spellCheck={false}
                disabled={discovering || syncing}
                data-agent-registry-quota-project=""
                onChange={(event) => setQuotaProject(event.target.value)}
              />
            </div>
          </div>
          <div className="fm-forges-field">
            <label htmlFor={`${ids}-engine`}>{m.integrationsAgentRegistryEngine()}</label>
            <Input
              mono
              id={`${ids}-engine`}
              value={engine}
              autoComplete="off"
              spellCheck={false}
              disabled={discovering || syncing}
              data-agent-registry-engine=""
              onChange={(event) => setEngine(event.target.value)}
            />
          </div>
          <div className="fm-forges-aside-actions">
            <Button
              type="submit"
              variant="primary"
              size="sm"
              pending={discovering}
              pendingLabel={m.integrationsAgentRegistryDiscovering()}
              disabled={!canDiscover}
              data-agent-registry-discover=""
            >
              {m.integrationsAgentRegistryDiscover()}
            </Button>
            <Button variant="ghost" size="sm" disabled={discovering || syncing} onClick={onCancel}>
              {INTEGRATIONS_MCP_WORDS.cancel}
            </Button>
          </div>
        </form>

        {discovered && (
          <div
            data-agent-registry-preview=""
            style={{ display: "grid", gap: "var(--space-2)", marginTop: "var(--space-3)" }}
          >
            <div style={{ fontSize: "var(--text-sm)", color: "var(--fg-2)" }}>
              {discovered.servers.length === 0
                ? m.integrationsAgentRegistryEmpty({
                    project: discovered.project,
                    location: discovered.location,
                  })
                : m.integrationsAgentRegistryFound({
                    count: formatNumber(discovered.servers.length),
                    project: discovered.project,
                    location: discovered.location,
                  })}
            </div>

            {discovered.servers.length > 0 && (
              <>
                <div
                  style={{
                    display: "grid",
                    gap: "var(--space-1)",
                    maxHeight: "260px",
                    overflowY: "auto",
                  }}
                >
                  {discovered.servers.map((server) => {
                    const selectable = server.status === "ready" && server.runs !== null;
                    const checked = selectable && selected.has(server.id);
                    return (
                      <label
                        key={server.id}
                        data-agent-registry-row={server.id}
                        style={{
                          display: "grid",
                          gridTemplateColumns: "auto 1fr auto",
                          alignItems: "start",
                          gap: "var(--space-2)",
                          padding: "var(--space-2)",
                          borderRadius: "var(--radius-sm)",
                          border: "1px solid var(--line-1)",
                          background: "var(--bg-1)",
                          opacity: selectable ? 1 : 0.72,
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={!selectable || syncing}
                          onChange={() => toggleServer(server.id)}
                        />
                        <div style={{ display: "grid", gap: "2px", minWidth: 0 }}>
                          <span style={{ fontSize: "var(--text-sm)", color: "var(--fg-1)" }}>
                            {server.name}
                          </span>
                          {server.runs && (
                            <code
                              className="inf-mono"
                              style={{
                                fontSize: "var(--text-xs)",
                                color: "var(--fg-3)",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {server.runs}
                            </code>
                          )}
                          {server.statusReason && (
                            <span style={{ fontSize: "var(--text-xs)", color: "var(--fg-3)" }}>
                              {server.statusReason}
                            </span>
                          )}
                          {defaultOffDestructive && server.defaultOffTools.length > 0 && (
                            <span style={{ fontSize: "var(--text-xs)", color: "var(--fg-2)" }}>
                              {m.integrationsAgentRegistryDefaultOffCount({
                                count: formatNumber(server.defaultOffTools.length),
                              })}
                            </span>
                          )}
                        </div>
                        <div style={{ display: "flex", gap: "var(--space-1)", flexWrap: "wrap" }}>
                          {server.runs && <Badge>{authModeLabel(server.authMode)}</Badge>}
                          <Badge>{statusLabel(server.status)}</Badge>
                        </div>
                      </label>
                    );
                  })}
                </div>

                <label
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "var(--space-2)",
                    fontSize: "var(--text-sm)",
                    color: "var(--fg-2)",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={defaultOffDestructive}
                    disabled={syncing}
                    data-agent-registry-default-off=""
                    onChange={(event) => setDefaultOffDestructive(event.target.checked)}
                  />
                  <span>{m.integrationsAgentRegistryDefaultOffToggle()}</span>
                </label>

                {needsGoogleOAuth && (
                  <div
                    data-agent-registry-oauth=""
                    style={{
                      display: "grid",
                      gap: "var(--space-2)",
                      padding: "var(--space-2)",
                      borderRadius: "var(--radius-sm)",
                      border: "1px solid var(--line-1)",
                      background: "var(--bg-1)",
                    }}
                  >
                    <div style={{ fontSize: "var(--text-xs)", color: "var(--fg-2)" }}>
                      {m.integrationsAgentRegistryOAuthHint()}
                    </div>
                    <div>
                      <code className="inf-mono">{returnAddress}</code>
                      <Button
                        variant="secondary"
                        size="sm"
                        pending={copying.state === "copying"}
                        style={{ marginInlineStart: "var(--space-2)" }}
                        onClick={() => void copying.copy()}
                      >
                        {m.integrationsMcpOwnAppCopy()}
                      </Button>
                      {copying.status}
                    </div>
                    <div className="fm-forges-field">
                      <label htmlFor={`${ids}-client-id`}>{m.integrationsMcpOwnAppId()}</label>
                      <Input
                        mono
                        id={`${ids}-client-id`}
                        value={clientId}
                        autoComplete="off"
                        spellCheck={false}
                        disabled={syncing}
                        data-agent-registry-client-id=""
                        onChange={(event) => setClientId(event.target.value)}
                      />
                    </div>
                    <div className="fm-forges-field">
                      <label htmlFor={`${ids}-client-secret`}>
                        {m.integrationsMcpOwnAppSecret()}
                      </label>
                      <Input
                        mono
                        id={`${ids}-client-secret`}
                        type="password"
                        value={clientSecret}
                        autoComplete="off"
                        spellCheck={false}
                        disabled={syncing}
                        data-agent-registry-client-secret=""
                        onChange={(event) => setClientSecret(event.target.value)}
                      />
                    </div>
                  </div>
                )}

                {needsCloudRunIam && (
                  <div
                    data-agent-registry-cloud-run-iam=""
                    style={{
                      display: "grid",
                      gap: "var(--space-2)",
                      padding: "var(--space-2)",
                      borderRadius: "var(--radius-sm)",
                      border: "1px solid var(--line-1)",
                      background: "var(--bg-1)",
                    }}
                  >
                    <div style={{ fontSize: "var(--text-xs)", color: "var(--fg-2)" }}>
                      {m.integrationsAgentRegistryCloudRunIamHint()}
                    </div>
                    <div className="fm-forges-field">
                      <label htmlFor={`${ids}-impersonate-sa`}>
                        {m.integrationsAgentRegistryImpersonateServiceAccount()}
                      </label>
                      <Input
                        mono
                        id={`${ids}-impersonate-sa`}
                        value={impersonateServiceAccount}
                        placeholder={SERVICE_ACCOUNT_PLACEHOLDER}
                        autoComplete="off"
                        spellCheck={false}
                        disabled={syncing}
                        data-agent-registry-impersonate-sa=""
                        onChange={(event) => setImpersonateServiceAccount(event.target.value)}
                      />
                    </div>
                  </div>
                )}

                <div className="fm-forges-aside-actions">
                  <Button
                    variant="primary"
                    size="sm"
                    pending={syncing}
                    pendingLabel={m.integrationsAgentRegistrySyncing()}
                    disabled={!canSync}
                    data-agent-registry-sync=""
                    onClick={() => void sync()}
                  >
                    {m.integrationsAgentRegistrySync({
                      count: formatNumber(selectedServers.length),
                    })}
                  </Button>
                </div>
              </>
            )}
          </div>
        )}

        {syncResult && (
          <div
            role="status"
            aria-live="polite"
            data-agent-registry-result=""
            style={{
              display: "grid",
              gap: "var(--space-1)",
              fontSize: "var(--text-sm)",
              marginTop: "var(--space-2)",
            }}
          >
            <div style={{ color: syncResult.failed.length > 0 ? "var(--danger)" : "var(--ok)" }}>
              {m.integrationsAgentRegistryResult({
                added: formatNumber(syncResult.added.length),
                skipped: formatNumber(syncResult.skipped.length),
                failed: formatNumber(syncResult.failed.length),
              })}
            </div>
            {syncResult.failed.length > 0 && (
              <ul
                data-agent-registry-failures=""
                style={{
                  margin: 0,
                  paddingInlineStart: "1.2rem",
                  display: "grid",
                  gap: "4px",
                  fontSize: "var(--text-xs)",
                  color: "var(--danger)",
                }}
              >
                {syncResult.failed.map((item) => (
                  <li key={`${item.name}:${item.error}`}>
                    <strong>{item.name}</strong>: {item.error}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        <span
          role="alert"
          data-agent-registry-problem=""
          style={{ display: "block", fontSize: "var(--text-sm)", color: "var(--danger)" }}
        >
          {problem}
        </span>
      </div>
    </section>
  );
}
