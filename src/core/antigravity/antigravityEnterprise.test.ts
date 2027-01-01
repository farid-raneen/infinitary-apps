import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ANTIGRAVITY_PROVIDER_ID,
  antigravityAccountServesFirstmate,
  hasAntigravityEnterpriseConfig,
  isConsumerAntigravityTier,
  isEnterpriseAntigravityTier,
  isUnmeteredAntigravityAccount,
  normalizeAntigravityEnterprise,
} from "@shared/antigravity";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import {
  readEnvAntigravityEnterprise,
  resolveAntigravityLaunchContext,
} from "./antigravityEnterprise";
import { antigravityTokenFile, linkAgyOwnSignIn } from "./antigravityFolder";

describe("Antigravity Gemini Enterprise eligibility & ToS boundary", () => {
  it("keeps consumer personal Antigravity accounts strictly crewmate-only", () => {
    expect(
      antigravityAccountServesFirstmate({
        providerId: ANTIGRAVITY_PROVIDER_ID,
      }),
    ).toBe(false);
    expect(
      antigravityAccountServesFirstmate({
        providerId: ANTIGRAVITY_PROVIDER_ID,
        plan: "Google AI Pro",
      }),
    ).toBe(false);
    expect(
      antigravityAccountServesFirstmate({
        providerId: ANTIGRAVITY_PROVIDER_ID,
        plan: "Google AI Ultra",
      }),
    ).toBe(false);
    expect(
      antigravityAccountServesFirstmate({
        providerId: ANTIGRAVITY_PROVIDER_ID,
        plan: "Antigravity Starter Quota",
      }),
    ).toBe(false);
    expect(isConsumerAntigravityTier("Google AI Pro")).toBe(true);
    expect(isConsumerAntigravityTier("Antigravity Starter Quota")).toBe(true);
    expect(isEnterpriseAntigravityTier("Google AI Pro")).toBe(false);
  });

  it("allows Gemini Enterprise / Google Cloud-backed Antigravity accounts to serve First Mate", () => {
    expect(
      antigravityAccountServesFirstmate({
        providerId: ANTIGRAVITY_PROVIDER_ID,
        antigravityEnterprise: { project: "gemini-enterprise-subscription" },
      }),
    ).toBe(true);
    expect(
      antigravityAccountServesFirstmate({
        providerId: ANTIGRAVITY_PROVIDER_ID,
        antigravityEnterprise: {
          profile: "raneen",
          workDir: "~/firstmate-work",
        },
      }),
    ).toBe(true);
    expect(
      antigravityAccountServesFirstmate({
        providerId: ANTIGRAVITY_PROVIDER_ID,
        plan: "Gemini Enterprise",
      }),
    ).toBe(true);
    expect(isEnterpriseAntigravityTier("Gemini Enterprise")).toBe(true);
    expect(isEnterpriseAntigravityTier("gcp-ge-standard-tier")).toBe(true);
    expect(isEnterpriseAntigravityTier("gcp-ge-plus-tier")).toBe(true);
    expect(isEnterpriseAntigravityTier("gcp-ge-payg")).toBe(true);
    expect(isConsumerAntigravityTier("Gemini Enterprise")).toBe(false);
    expect(isConsumerAntigravityTier("gcp-ge-standard-tier")).toBe(false);

    // Unmetered classification covers ADC, OAuth Enterprise, and gcp-ge-* tiers,
    // while leaving consumer personal accounts metered.
    expect(isUnmeteredAntigravityAccount({ antigravityEnterprise: { authMode: "adc" } })).toBe(
      true,
    );
    expect(
      isUnmeteredAntigravityAccount({
        antigravityEnterprise: { project: "gemini-enterprise-subscription" },
      }),
    ).toBe(true);
    expect(isUnmeteredAntigravityAccount({ plan: "gcp-ge-standard-tier" })).toBe(true);
    expect(isUnmeteredAntigravityAccount({ plan: "Google AI Ultra" })).toBe(false);
    expect(isUnmeteredAntigravityAccount({})).toBe(false);
  });

  it("vetoes First Mate eligibility when a live consumer tier is reported despite Enterprise settings", () => {
    expect(
      antigravityAccountServesFirstmate({
        providerId: ANTIGRAVITY_PROVIDER_ID,
        antigravityEnterprise: { project: "gemini-enterprise-subscription" },
        plan: "Google AI Pro",
      }),
    ).toBe(false);
  });

  it("normalizes blank fields away and reads INFINITARY_ANTIGRAVITY_* defaults", () => {
    expect(
      normalizeAntigravityEnterprise({
        project: "  gemini-enterprise-subscription ",
        location: "   ",
      }),
    ).toEqual({ project: "gemini-enterprise-subscription" });
    expect(hasAntigravityEnterpriseConfig(normalizeAntigravityEnterprise({ location: " " }))).toBe(
      false,
    );
    expect(
      readEnvAntigravityEnterprise({
        INFINITARY_ANTIGRAVITY_PROJECT: "gemini-enterprise-subscription",
        INFINITARY_ANTIGRAVITY_LOCATION: "global",
        INFINITARY_ANTIGRAVITY_PROFILE: "raneen",
        INFINITARY_ANTIGRAVITY_WORKDIR: "~/firstmate-work",
      }),
    ).toEqual({
      project: "gemini-enterprise-subscription",
      location: "global",
      profile: "raneen",
      workDir: "~/firstmate-work",
    });
  });
});

describe("resolveAntigravityLaunchContext - Mise & directory-scoped agy setups", () => {
  it("resolves Mise workDir env, expands user paths, preserves ~/.local/bin wrapper, and sets GCP env vars", () => {
    const root = scratchDir("infinitary-agy-mise-");
    const userHome = join(root, "home-farid");
    const localBin = join(userHome, ".local", "bin");
    const miseInstallDir = join(userHome, ".local", "share", "mise", "installs", "agy", "latest");
    const workDir = join(userHome, "workspace-enterprise");
    const profileHome = join(userHome, ".gemini-profiles", "raneen");
    const adcFile = join(userHome, ".config", "gcloud", "adc-raneen.json");
    mkdirSync(localBin, { recursive: true });
    mkdirSync(miseInstallDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    mkdirSync(profileHome, { recursive: true });

    const wrapperAgy = join(localBin, "agy");
    const miseAgy = join(miseInstallDir, "agy");
    writeFileSync(wrapperAgy, "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(miseAgy, "#!/bin/sh\n", { mode: 0o755 });

    const miseCalls: string[] = [];
    const context = resolveAntigravityLaunchContext(
      {
        HOME: userHome,
        PATH: "/usr/bin:/bin",
      },
      {
        project: "gemini-enterprise-subscription",
        location: "global",
        profile: "raneen",
        workDir: "~/workspace-enterprise",
        profileHome: "~/.gemini-profiles/raneen",
        credentialsPath: "~/.config/gcloud/adc-raneen.json",
      },
      {
        platform: "linux",
        isExecutable: (candidate) => candidate === wrapperAgy || candidate === miseAgy,
        mise: (cwd) => {
          miseCalls.push(cwd);
          return {
            env: {
              CLOUDSDK_ACTIVE_CONFIG_NAME: "raneen",
              GH_CONFIG_DIR: join(userHome, ".config", "gh-raneen"),
              PATH: `${miseInstallDir}:/usr/bin:/bin`,
            },
            agyPath: miseAgy,
          };
        },
      },
    );

    expect(miseCalls).toEqual([workDir]);
    expect(context.enterpriseBacked).toBe(true);
    expect(context.processCwd).toBe(workDir);
    // Preserves the directory-aware ~/.local/bin/agy wrapper even though HOME moved to profileHome!
    expect(context.executable).toBe(wrapperAgy);
    expect(context.env.HOME).toBe(profileHome);
    expect(context.env.AGY_PROFILE).toBe("raneen");
    expect(context.env.GOOGLE_CLOUD_PROJECT).toBe("gemini-enterprise-subscription");
    expect(context.env.GOOGLE_CLOUD_QUOTA_PROJECT).toBe("gemini-enterprise-subscription");
    expect(context.env.CLOUDSDK_CORE_PROJECT).toBe("gemini-enterprise-subscription");
    expect(context.env.GOOGLE_CLOUD_LOCATION).toBe("global");
    expect(context.env.GOOGLE_APPLICATION_CREDENTIALS).toBe(adcFile);
    expect(context.env.CLOUDSDK_ACTIVE_CONFIG_NAME).toBe("raneen");
    expect(context.env.GH_CONFIG_DIR).toBe(join(userHome, ".config", "gh-raneen"));
  });

  it("falls back to Mise's resolved agy binary when ~/.local/bin has no wrapper", () => {
    const root = scratchDir("infinitary-agy-mise-bin-");
    const userHome = join(root, "home");
    const workDir = join(userHome, "enterprise");
    const miseInstallDir = join(userHome, ".local", "share", "mise", "installs", "agy", "1.5.26");
    const miseAgy = join(miseInstallDir, "agy");
    mkdirSync(workDir, { recursive: true });

    const context = resolveAntigravityLaunchContext(
      { HOME: userHome, PATH: "/usr/bin" },
      { project: "gcp-proj", workDir },
      {
        platform: "linux",
        isExecutable: (candidate) => candidate === miseAgy,
        mise: () => ({ env: {}, agyPath: miseAgy }),
      },
    );

    expect(context.executable).toBe(miseAgy);
    expect(context.env.GOOGLE_CLOUD_LOCATION).toBe("global");
  });
});

describe("Antigravity token isolation between personal HOME and Gemini Enterprise profiles", () => {
  it("links only the Enterprise profile token into --gemini-dir and never cross-contaminates personal HOME tokens", () => {
    const root = scratchDir("infinitary-agy-token-isolation-");
    const personalHome = join(root, "personal-home");
    const enterpriseHome = join(root, "personal-home", ".gemini-profiles", "raneen");
    const seatGeminiDir = join(root, "app-data", "firstmate", "antigravity");

    const personalToken = antigravityTokenFile(join(personalHome, ".gemini"));
    const enterpriseToken = antigravityTokenFile(join(enterpriseHome, ".gemini"));
    mkdirSync(join(personalHome, ".gemini", "antigravity-cli"), { recursive: true });
    mkdirSync(join(enterpriseHome, ".gemini", "antigravity-cli"), { recursive: true });
    writeFileSync(personalToken, "PERSONAL-CONSUMER-TOKEN");
    writeFileSync(enterpriseToken, "ENTERPRISE-GCP-TOKEN");

    // 1. Explicit profileHome links the Enterprise token, never personalHome's token.
    const explicit = resolveAntigravityLaunchContext(
      { HOME: personalHome, PATH: "/usr/bin" },
      { project: "gemini-enterprise-subscription", profileHome: enterpriseHome },
      { platform: "linux", isExecutable: () => false },
    );
    expect(explicit.skipDefaultTokenLink).toBe(false);
    linkAgyOwnSignIn(seatGeminiDir, explicit.tokenEnv, "linux");
    const linked = antigravityTokenFile(seatGeminiDir);
    expect(existsSync(linked)).toBe(true);
    expect(lstatSync(linked).isSymbolicLink()).toBe(true);
    expect(readFileSync(linked, "utf8")).toBe("ENTERPRISE-GCP-TOKEN");

    // 2. Named profile (`AGY_PROFILE=raneen`) without explicit profileHome auto-discovers ~/.gemini-profiles/raneen.
    const byProfile = resolveAntigravityLaunchContext(
      { HOME: personalHome, PATH: "/usr/bin" },
      { profile: "raneen", project: "gemini-enterprise-subscription" },
      { platform: "linux", isExecutable: () => false },
    );
    expect(byProfile.skipDefaultTokenLink).toBe(false);
    expect(byProfile.tokenEnv.HOME).toBe(enterpriseHome);

    // 3. Named profile whose wrapper manages a non-existent profile dir sets skipDefaultTokenLink=true
    // so personalHome's token is NEVER linked into --gemini-dir!
    const uncreatedProfileDir = join(root, "app-data", "uncreated-seat");
    const wrapperManaged = resolveAntigravityLaunchContext(
      { HOME: personalHome, PATH: "/usr/bin" },
      { profile: "other-enterprise-profile", project: "gemini-enterprise-subscription" },
      { platform: "linux", isExecutable: () => false },
    );
    expect(wrapperManaged.skipDefaultTokenLink).toBe(true);
    expect(existsSync(antigravityTokenFile(uncreatedProfileDir))).toBe(false);
  });

  it("sets AGY_ADC_AUTH, GCP env vars, skipDefaultTokenLink, and Linux D-Bus isolation for authMode adc", () => {
    const root = scratchDir("infinitary-agy-adc-");
    const userHome = join(root, "home");
    const adcFile = join(userHome, ".config", "gcloud", "adc-raneen-agentic-dev.json");
    const realAgy = join(
      userHome,
      ".local",
      "share",
      "mise",
      "installs",
      "antigravity-cli",
      "latest",
      "agy",
    );

    const context = resolveAntigravityLaunchContext(
      { HOME: userHome, PATH: "/usr/bin" },
      {
        authMode: "adc",
        project: "raneen-agentic-development",
        credentialsPath: "~/.config/gcloud/adc-raneen-agentic-dev.json",
        command: realAgy,
      },
      { platform: "linux", isExecutable: (candidate) => candidate === realAgy },
    );

    expect(context.authMode).toBe("adc");
    expect(context.enterpriseBacked).toBe(true);
    expect(context.skipDefaultTokenLink).toBe(true);
    expect(context.executable).toBe(realAgy);
    expect(context.env.AGY_ADC_AUTH).toBe("true");
    expect(context.env.GOOGLE_APPLICATION_CREDENTIALS).toBe(adcFile);
    expect(context.env.GOOGLE_CLOUD_PROJECT).toBe("raneen-agentic-development");
    expect(context.env.GOOGLE_CLOUD_QUOTA_PROJECT).toBe("raneen-agentic-development");
    expect(context.env.GOOGLE_CLOUD_LOCATION).toBe("global");
    expect(context.env.DBUS_SESSION_BUS_ADDRESS).toBe("disabled:");
  });

  it("pins AGY_PROFILE=personal for consumer accounts and isolates Linux D-Bus for explicit profileHome", () => {
    const root = scratchDir("infinitary-agy-consumer-dbus-");
    const userHome = join(root, "home");
    const profileHome = join(userHome, ".gemini-profiles", "raneen");

    const consumer = resolveAntigravityLaunchContext(
      { HOME: userHome, PATH: "/usr/bin" },
      undefined,
      { platform: "linux", isExecutable: () => false },
    );
    expect(consumer.enterpriseBacked).toBe(false);
    expect(consumer.env.AGY_PROFILE).toBe("personal");

    const enterprise = resolveAntigravityLaunchContext(
      { HOME: userHome, PATH: "/usr/bin" },
      { project: "gemini-enterprise-subscription", profileHome },
      { platform: "linux", isExecutable: () => false },
    );
    expect(enterprise.hasExplicitProfileHome).toBe(true);
    expect(enterprise.env.HOME).toBe(profileHome);
    expect(enterprise.env.DBUS_SESSION_BUS_ADDRESS).toBe("disabled:");
    expect(enterprise.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("1");

    const macEnterprise = resolveAntigravityLaunchContext(
      { HOME: userHome, PATH: "/usr/bin" },
      { project: "gemini-enterprise-subscription", profileHome },
      { platform: "darwin", isExecutable: () => false },
    );
    expect(macEnterprise.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("1");
    expect(macEnterprise.env.DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
  });

  it("stays compatible with Mise GOOGLE_APPLICATION_CREDENTIALS / CLOUDSDK_ACTIVE_CONFIG_NAME without env clashes", () => {
    const root = scratchDir("infinitary-agy-mise-compat-");
    const userHome = join(root, "home");
    const miseBaseEnv: NodeJS.ProcessEnv = {
      HOME: userHome,
      PATH: "/usr/bin",
      CLOUDSDK_ACTIVE_CONFIG_NAME: "raneen-cdp",
      GOOGLE_APPLICATION_CREDENTIALS: join(userHome, ".config", "gcloud", "adc-raneen.json"),
      GH_CONFIG_DIR: join(userHome, ".config", "gh-work"),
      AGY_ADC_AUTH: "true",
      AGY_PROFILE: "personal",
    };

    // OAuth account clears ambient AGY_ADC_AUTH so agy uses OAuth, while preserving Mise CLI env.
    const workOauth = resolveAntigravityLaunchContext(
      miseBaseEnv,
      {
        authMode: "oauth",
        project: "gemini-enterprise-subscription",
        profileHome: join(userHome, ".gemini-profiles", "raneen"),
      },
      { platform: "linux", isExecutable: () => false },
    );
    expect(workOauth.env.AGY_ADC_AUTH).toBeUndefined();
    expect(workOauth.env.CLOUDSDK_ACTIVE_CONFIG_NAME).toBe("raneen-cdp");
    expect(workOauth.env.GH_CONFIG_DIR).toBe(join(userHome, ".config", "gh-work"));

    // ADC account overrides GOOGLE_APPLICATION_CREDENTIALS with its dedicated file and clears ambient AGY_PROFILE.
    const adcFile = join(userHome, ".config", "gcloud", "adc-raneen-agentic-dev.json");
    const firstmateAdc = resolveAntigravityLaunchContext(
      miseBaseEnv,
      {
        authMode: "adc",
        project: "raneen-agentic-development",
        credentialsPath: adcFile,
      },
      { platform: "linux", isExecutable: () => false },
    );
    expect(firstmateAdc.env.AGY_ADC_AUTH).toBe("true");
    expect(firstmateAdc.env.GOOGLE_APPLICATION_CREDENTIALS).toBe(adcFile);
    expect(firstmateAdc.env.GOOGLE_CLOUD_QUOTA_PROJECT).toBe("raneen-agentic-development");
    expect(firstmateAdc.env.AGY_PROFILE).toBeUndefined();
  });
});
