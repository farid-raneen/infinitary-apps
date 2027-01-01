import type { AccountView } from "@shared/accounts";
import {
  ANTIGRAVITY_ENTERPRISE_NAME_MAX,
  ANTIGRAVITY_ENTERPRISE_PATH_MAX,
  type AntigravityAuthMode,
  type AntigravityEnterpriseConfig,
  hasAntigravityEnterpriseConfig,
  normalizeAntigravityEnterprise,
} from "@shared/antigravity";
import * as m from "@shared/i18n/messages.generated";
import { useId, useState } from "react";
import { create } from "zustand";
import type { RowMenuItem } from "../design";
import { Button, Input } from "../design";
import { SettingError } from "./settingRows";

/**
 * The Gemini Enterprise sheet (docs/antigravity-client.md): under an
 * Antigravity row on the first mate's computer, configures the Google Cloud
 * project, profile, Mise working folder or command so Gemini Enterprise / GCP
 * Antigravity accounts can run the first mate as well as crewmates while
 * consumer personal Antigravity sign-ins remain crewmates only.
 */
export const useAntigravityEnterpriseSheet = create<{ open: string | null }>(() => ({
  open: null,
}));

export function openAntigravityEnterpriseSheet(accountId: string): void {
  useAntigravityEnterpriseSheet.setState({ open: accountId });
}

export function closeAntigravityEnterpriseSheet(): void {
  useAntigravityEnterpriseSheet.setState({ open: null });
}

/** The row's menu item, naming the Google Cloud project once one is configured. */
export function antigravityEnterpriseItem(
  accountId: string,
  config: AntigravityEnterpriseConfig | undefined,
): RowMenuItem {
  const project = config?.project;
  return {
    id: "antigravity-enterprise",
    label: m.settingsSubscriptionsMenuAntigravityEnterprise(),
    detail: project
      ? m.settingsAntigravityEnterpriseTagWords({ project })
      : m.settingsSubscriptionsMenuAntigravityEnterpriseDetail(),
    onSelect: () => openAntigravityEnterpriseSheet(accountId),
  };
}

export function AntigravityEnterpriseSheet({
  account,
  save,
}: {
  account: Pick<AccountView, "id" | "antigravityEnterprise">;
  save: (config: AntigravityEnterpriseConfig | null) => Promise<unknown>;
}) {
  const initial = account.antigravityEnterprise;
  const [authMode, setAuthMode] = useState<AntigravityAuthMode>(initial?.authMode ?? "oauth");
  const [project, setProject] = useState(initial?.project ?? "");
  const [location, setLocation] = useState(initial?.location ?? "");
  const [profile, setProfile] = useState(initial?.profile ?? "");
  const [workDir, setWorkDir] = useState(initial?.workDir ?? "");
  const [profileHome, setProfileHome] = useState(initial?.profileHome ?? "");
  const [credentialsPath, setCredentialsPath] = useState(initial?.credentialsPath ?? "");
  const [command, setCommand] = useState(initial?.command ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const send = (value: AntigravityEnterpriseConfig | null) => {
    setSaving(true);
    setError(null);
    save(value).then(
      () => {
        setSaving(false);
        closeAntigravityEnterpriseSheet();
      },
      (caught: unknown) => {
        setError(caught instanceof Error ? caught.message : m.settingsSaveFailed());
        setSaving(false);
      },
    );
  };

  const baseId = useId();
  const fields = [
    {
      id: `${baseId}-project`,
      data: "project",
      label: m.settingsAntigravityEnterpriseProject(),
      value: project,
      set: (next: string) => setProject(next.slice(0, ANTIGRAVITY_ENTERPRISE_NAME_MAX)),
      autoFocus: true,
    },
    {
      id: `${baseId}-location`,
      data: "location",
      label: m.settingsAntigravityEnterpriseLocation(),
      value: location,
      set: (next: string) => setLocation(next.slice(0, 64)),
      // i18n-exempt: Google Cloud region identifier
      placeholder: "global",
    },
    {
      id: `${baseId}-profile`,
      data: "profile",
      label: m.settingsAntigravityEnterpriseProfile(),
      value: profile,
      set: (next: string) => setProfile(next.slice(0, ANTIGRAVITY_ENTERPRISE_NAME_MAX)),
    },
    {
      id: `${baseId}-work-dir`,
      data: "work-dir",
      label: m.settingsAntigravityEnterpriseWorkDir(),
      value: workDir,
      set: (next: string) => setWorkDir(next.slice(0, ANTIGRAVITY_ENTERPRISE_PATH_MAX)),
    },
    {
      id: `${baseId}-profile-home`,
      data: "profile-home",
      label: m.settingsAntigravityEnterpriseProfileHome(),
      value: profileHome,
      set: (next: string) => setProfileHome(next.slice(0, ANTIGRAVITY_ENTERPRISE_PATH_MAX)),
    },
    {
      id: `${baseId}-credentials`,
      data: "credentials",
      label: m.settingsAntigravityEnterpriseCredentials(),
      value: credentialsPath,
      set: (next: string) => setCredentialsPath(next.slice(0, ANTIGRAVITY_ENTERPRISE_PATH_MAX)),
    },
    {
      id: `${baseId}-command`,
      data: "command",
      label: m.settingsAntigravityEnterpriseCommand(),
      value: command,
      set: (next: string) => setCommand(next.slice(0, ANTIGRAVITY_ENTERPRISE_PATH_MAX)),
    },
  ] as const;

  return (
    <section
      className="fm-antigravity-enterprise"
      data-antigravity-enterprise-sheet={account.id}
      aria-label={m.settingsAntigravityEnterpriseTitle()}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        closeAntigravityEnterpriseSheet();
      }}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 8,
      }}
    >
      <div style={{ fontSize: "var(--text-sm)", color: "var(--fg-1)", fontWeight: 600 }}>
        {m.settingsAntigravityEnterpriseTitle()}
      </div>
      <div style={{ fontSize: "var(--text-sm)", color: "var(--fg-2)" }}>
        {m.settingsAntigravityEnterpriseIntro()}
      </div>
      <form
        style={{ display: "flex", flexDirection: "column", gap: 8 }}
        onSubmit={(event) => {
          event.preventDefault();
          const normalized = normalizeAntigravityEnterprise({
            authMode,
            project,
            location,
            profile,
            workDir,
            profileHome,
            credentialsPath,
            command,
          });
          if (!normalized || !hasAntigravityEnterpriseConfig(normalized)) {
            setError(m.settingsAntigravityEnterpriseNeeded());
            return;
          }
          send(normalized);
        }}
      >
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(14rem, 1fr))",
            gap: 8,
          }}
        >
          <div
            data-antigravity-enterprise-field="auth-mode"
            style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}
          >
            <label
              htmlFor={`${baseId}-auth-mode`}
              style={{ fontSize: "var(--text-xs)", color: "var(--fg-3)" }}
            >
              {m.settingsAntigravityEnterpriseAuthMode()}
            </label>
            <select
              id={`${baseId}-auth-mode`}
              value={authMode}
              onChange={(event) => {
                const next = event.target.value;
                if (next === "oauth" || next === "adc") setAuthMode(next);
                setError(null);
              }}
              style={{
                height: 30,
                paddingInline: 8,
                fontSize: "var(--text-sm)",
                fontFamily: "var(--font-sans)",
                color: "var(--fg-1)",
                background: "var(--bg-1)",
                border: "1px solid var(--line-2)",
                borderRadius: "var(--radius-s)",
              }}
            >
              <option value="oauth">{m.settingsAntigravityEnterpriseAuthOauth()}</option>
              <option value="adc">{m.settingsAntigravityEnterpriseAuthAdc()}</option>
            </select>
          </div>
          {fields.map((field) => {
            const extraProps = {
              id: field.id,
              ...("placeholder" in field && field.placeholder
                ? { placeholder: field.placeholder }
                : {}),
              ...("autoFocus" in field && field.autoFocus ? { autoFocus: true } : {}),
            };
            return (
              <div
                key={field.data}
                data-antigravity-enterprise-field={field.data}
                style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}
              >
                <label
                  htmlFor={field.id}
                  style={{ fontSize: "var(--text-xs)", color: "var(--fg-3)" }}
                >
                  {field.label}
                </label>
                <Input
                  mono
                  value={field.value}
                  onChange={(event) => {
                    field.set(event.target.value);
                    setError(null);
                  }}
                  {...extraProps}
                />
              </div>
            );
          })}
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <Button variant="primary" size="sm" type="submit" pending={saving}>
            {m.settingsAntigravityEnterpriseSave()}
          </Button>
          {hasAntigravityEnterpriseConfig(initial) && (
            <Button variant="danger" size="sm" pending={saving} onClick={() => send(null)}>
              {m.settingsAntigravityEnterpriseRemove()}
            </Button>
          )}
          <Button variant="ghost" size="sm" onClick={closeAntigravityEnterpriseSheet}>
            {m.settingsAntigravityEnterpriseCancel()}
          </Button>
        </div>
      </form>
      <SettingError error={error} surface="antigravity-enterprise" />
    </section>
  );
}
