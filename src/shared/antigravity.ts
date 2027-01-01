import { z } from "zod";
import { HERE } from "./deviceNames.ts";
import * as m from "./i18n/messages.generated.ts";
import type { SignInWarning } from "./providers.ts";

/**
 * Antigravity on a person's Google AI plan (INF-3776, the captain's
 * approved plan; docs/antigravity-client.md): the provider id its accounts
 * are stored under, which is also the provider an Antigravity-served model
 * is named under, and the words its sign-in shows before anything starts.
 * Shared so the renderer, the core and the journeys never drift on them.
 */

/** The provider id of a Google AI plan run through the installed Antigravity. */
export const ANTIGRAVITY_PROVIDER_ID = "google-antigravity";

export const ANTIGRAVITY_ENTERPRISE_NAME_MAX = 128;
export const ANTIGRAVITY_ENTERPRISE_PATH_MAX = 4096;

export const antigravityAuthModeSchema = z.enum(["oauth", "adc"]);
export type AntigravityAuthMode = z.infer<typeof antigravityAuthModeSchema>;

/**
 * Non-secret Gemini Enterprise / Google Cloud settings for an Antigravity
 * account (docs/antigravity-client.md, "Gemini Enterprise"): authentication
 * mode (`oauth` or `adc`), project and location, optional Application Default
 * Credentials path, optional isolated profile home or wrapper profile name,
 * optional Mise / workspace directory, and optional `agy` executable path.
 * No secret or token value ever lives here.
 */
export const antigravityEnterpriseSchema = z.strictObject({
  authMode: antigravityAuthModeSchema.optional(),
  project: z.string().trim().min(1).max(ANTIGRAVITY_ENTERPRISE_NAME_MAX).optional(),
  location: z.string().trim().min(1).max(64).optional(),
  credentialsPath: z.string().trim().min(1).max(ANTIGRAVITY_ENTERPRISE_PATH_MAX).optional(),
  profileHome: z.string().trim().min(1).max(ANTIGRAVITY_ENTERPRISE_PATH_MAX).optional(),
  profile: z.string().trim().min(1).max(ANTIGRAVITY_ENTERPRISE_NAME_MAX).optional(),
  workDir: z.string().trim().min(1).max(ANTIGRAVITY_ENTERPRISE_PATH_MAX).optional(),
  command: z.string().trim().min(1).max(ANTIGRAVITY_ENTERPRISE_PATH_MAX).optional(),
});
export type AntigravityEnterpriseConfig = z.infer<typeof antigravityEnterpriseSchema>;

/** Trims every field and drops blank ones; undefined when nothing is set. */
export function normalizeAntigravityEnterprise(
  input: AntigravityEnterpriseConfig | null | undefined,
): AntigravityEnterpriseConfig | undefined {
  if (!input) return undefined;
  const trim = (value: string | undefined) => {
    const trimmed = value?.trim();
    return trimmed ? trimmed : undefined;
  };
  const authMode =
    input.authMode === "adc" || input.authMode === "oauth" ? input.authMode : undefined;
  const project = trim(input.project);
  const location = trim(input.location);
  const credentialsPath = trim(input.credentialsPath);
  const profileHome = trim(input.profileHome);
  const profile = trim(input.profile);
  const workDir = trim(input.workDir);
  const command = trim(input.command);
  const normalized: AntigravityEnterpriseConfig = {
    ...(authMode ? { authMode } : {}),
    ...(project ? { project } : {}),
    ...(location ? { location } : {}),
    ...(credentialsPath ? { credentialsPath } : {}),
    ...(profileHome ? { profileHome } : {}),
    ...(profile ? { profile } : {}),
    ...(workDir ? { workDir } : {}),
    ...(command ? { command } : {}),
  };
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

/** Whether `config` authenticates through Google Cloud Application Default Credentials (`AGY_ADC_AUTH`). */
export function isAntigravityAdcConfig(
  config: AntigravityEnterpriseConfig | null | undefined,
): boolean {
  return config?.authMode === "adc";
}

/**
 * Whether `config` names a Gemini Enterprise / Google Cloud setup rather than
 * only a custom `agy` binary path: ADC auth mode, or at least a project,
 * credentials path, profile, profile home or workspace Mise directory must be set.
 */
export function hasAntigravityEnterpriseConfig(
  config: AntigravityEnterpriseConfig | null | undefined,
): boolean {
  const normalized = normalizeAntigravityEnterprise(config);
  return Boolean(
    normalized &&
      (normalized.authMode === "adc" ||
        normalized.project ||
        normalized.credentialsPath ||
        normalized.profile ||
        normalized.profileHome ||
        normalized.workDir),
  );
}

const CONSUMER_TIER_RE = /\b(google ai (pro|ultra|plus)|antigravity starter|free[- ]tier)\b/i;
const ENTERPRISE_TIER_RE =
  /\b(gemini.*enterprise|code assist enterprise|google cloud|gcp-ge-[a-z0-9-]+)\b/i;

/**
 * Quota row reason for Google Cloud / Gemini Enterprise Antigravity accounts
 * where `agy /usage` exposes no per-model quota summary. Distinct from
 * `CLAUDE_ACCESS_REASON` so the Claude allowance-reader offer never triggers.
 */
export const ANTIGRAVITY_UNMETERED_REASON = "antigravity_gcp_unmetered";

/** Whether a plan tier `agy` reported in `session/new` is a consumer personal plan. */
export function isConsumerAntigravityTier(tier: string | undefined): boolean {
  return Boolean(tier && CONSUMER_TIER_RE.test(tier));
}

/** Whether a plan tier `agy` reported in `session/new` explicitly names Gemini Enterprise. */
export function isEnterpriseAntigravityTier(tier: string | undefined): boolean {
  return Boolean(tier && ENTERPRISE_TIER_RE.test(tier));
}

/**
 * Whether an Antigravity account is backed by Google Cloud / Gemini Enterprise
 * (Vertex AI ADC or OAuth Gemini Enterprise) where `agy /usage` returns no
 * per-model quota summary. Consumer personal accounts keep live meters even
 * when `keepGoingOnCredits` is enabled.
 */
export function isUnmeteredAntigravityAccount(account: {
  antigravityEnterprise?: AntigravityEnterpriseConfig | null | undefined;
  plan?: string | undefined;
}): boolean {
  return (
    isAntigravityAdcConfig(account.antigravityEnterprise) ||
    hasAntigravityEnterpriseConfig(account.antigravityEnterprise) ||
    isEnterpriseAntigravityTier(account.plan)
  );
}

/**
 * Localized billing line shown on the account row for an unmetered Google Cloud
 * or Gemini Enterprise Antigravity account.
 */
export function antigravityUnmeteredDetail(
  enterprise?: AntigravityEnterpriseConfig | null,
): string {
  return isAntigravityAdcConfig(enterprise)
    ? m.settingsSubscriptionsAntigravityGcpPayg()
    : m.settingsSubscriptionsAntigravityEnterpriseBilled();
}

/**
 * Whether an Antigravity account may seat the First Mate (issue #2065):
 * consumer personal Antigravity sign-ins stay crewmate-only, while Gemini
 * Enterprise / Google Cloud-backed sign-ins serve both First Mate and crew.
 * A reported consumer personal tier always vetoes First Mate eligibility.
 */
export function antigravityAccountServesFirstmate(
  account: {
    providerId: string;
    antigravityEnterprise?: AntigravityEnterpriseConfig | undefined;
    plan?: string | undefined;
  },
  extraEnterpriseBacking = false,
): boolean {
  if (account.providerId !== ANTIGRAVITY_PROVIDER_ID) return false;
  if (isConsumerAntigravityTier(account.plan)) return false;
  return (
    hasAntigravityEnterpriseConfig(account.antigravityEnterprise) ||
    extraEnterpriseBacking ||
    isEnterpriseAntigravityTier(account.plan)
  );
}

/** Google's terms for Antigravity, which the sign-in links to. */
export const ANTIGRAVITY_TERMS_URL = "https://antigravity.google/terms";

/**
 * Google's Antigravity FAQ, which the sign-in links to beside the terms:
 * its answers on third-party software and headless use say what the terms
 * allow in plainer words.
 */
export const ANTIGRAVITY_FAQ_URL = "https://antigravity.google/docs/faq";

/**
 * Google's reply on the program's issue tracker, which the sign-in links to
 * beside the terms: a coordinating agent handing whole tasks to unmodified
 * `agy acp` sessions for one person is allowed. Infinitary's crewmates are
 * that use; its first mate is not, so it never runs on Antigravity.
 */
export const ANTIGRAVITY_TERMS_REPLY_URL =
  "https://github.com/google-antigravity/antigravity-cli/issues/2065";

/**
 * What the sign-in says before the person presses anything (INF-7957's
 * approved plan): what Google's terms allow, what a breach costs, and that
 * Google's FAQ says the same, then the two buttons.
 * Getters, so each read speaks the language the process speaks now.
 * Nothing starts until Sign in with Google.
 */
export const ANTIGRAVITY_SIGN_IN_WORDS = {
  get title() {
    return m.accountsAntigravityWarningTitle();
  },
  sentencesAt(here: string = HERE.this): readonly string[] {
    return [
      m.accountsAntigravityWarningRuns({ here }),
      m.accountsAntigravityWarningClaude(),
      m.accountsAntigravityWarningSignIn(),
      m.accountsAntigravityWarningAllowed(),
      m.accountsAntigravityWarningCrewOnly(),
      m.accountsAntigravityWarningSuspend(),
      m.accountsAntigravityWarningFaq(),
    ];
  },
  get sentences(): readonly string[] {
    return this.sentencesAt();
  },
  get terms() {
    return m.accountsAntigravityLinkTerms();
  },
  get faq() {
    return m.accountsAntigravityLinkFaq();
  },
  get reply() {
    return m.accountsAntigravityLinkReply();
  },
  get go() {
    return m.accountsAntigravitySignInGo();
  },
  get notNow() {
    return m.accountsAntigravityNotNow();
  },
};

/** The catalog entry's sign-in warning, read afresh on each use. */
export const ANTIGRAVITY_SIGN_IN_WARNING: SignInWarning = {
  get title() {
    return ANTIGRAVITY_SIGN_IN_WORDS.title;
  },
  get sentences() {
    return ANTIGRAVITY_SIGN_IN_WORDS.sentences;
  },
  get links() {
    return [
      { label: ANTIGRAVITY_SIGN_IN_WORDS.terms, url: ANTIGRAVITY_TERMS_URL },
      { label: ANTIGRAVITY_SIGN_IN_WORDS.faq, url: ANTIGRAVITY_FAQ_URL },
      { label: ANTIGRAVITY_SIGN_IN_WORDS.reply, url: ANTIGRAVITY_TERMS_REPLY_URL },
    ];
  },
  get go() {
    return ANTIGRAVITY_SIGN_IN_WORDS.go;
  },
  get notNow() {
    return ANTIGRAVITY_SIGN_IN_WORDS.notNow;
  },
};

/**
 * Google's install page for the Antigravity CLI (`agy`), opened on its CLI
 * tab: the program Infinitary runs, which Google installs apart from its
 * Antigravity desktop app and IDE.
 */
export const ANTIGRAVITY_CLI_INSTALL_URL =
  "https://antigravity.google/docs/getting-started/?tab=cli";

/** The note beside the disabled Antigravity chip while no program is installed. */
export function antigravityChipInstallNote(): string {
  return m.accountsAntigravityInstallFirst();
}

/**
 * The one sentence a computer with no Antigravity program shows; with
 * `appFound`, the one that says Google's Antigravity app or IDE is there
 * but its command-line program, which Infinitary runs, is not.
 */
export function antigravityMissingText(here: string = HERE.this, appFound = false): string {
  return appFound
    ? m.accountsAntigravityMissingApp({ here })
    : m.accountsAntigravityMissing({ here });
}

/** The link beside the disabled chip, to Google's install page for the program. */
export function antigravityInstallLink(): { label: string; url: string } {
  return { label: m.accountsAntigravityInstallLink(), url: ANTIGRAVITY_CLI_INSTALL_URL };
}
