import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { ProtectedSecrets } from "../../src/core/secrets/protected";
import { SECRETS_WORDS } from "../../src/shared/secrets";
import { disposableCustody } from "../helpers/disposableCustody";
import { scratchDir } from "../helpers/scratchDirs";
import { cardBody } from "./frames";
import { launchSecrets, type SecretsJourneyGlobal } from "./lab1491Harness";
import { resizeWindow } from "./layout";
import { heroShot, regionShot, windowShot } from "./pictures";
import { settingsSection } from "./settings";
import { shownCard } from "./stack";
import { pressKey, runFromSearch } from "./windowKeys";

const OUT = process.env.LAB_OUT as string;
const SIZE = { width: 1180, height: 820 };
type Lab = SecretsJourneyGlobal & { secretsJourney: { empty: boolean } };

test("settings and the use card", async () => {
  test.setTimeout(180_000);
  const cwd = realpathSync(scratchDir("website-"));
  writeFileSync(join(cwd, "deploy.sh"), "exit 0\n");
  const launched = await launchSecrets({ deviceScaleFactor: 2 });
  const { app, page } = launched;
  try {
    await resizeWindow(app, page, SIZE);
    const title = await app.evaluate(async (_e, at) => {
      const { services } = (globalThis as Lab).secretsJourney.core;
      await services.secrets.put({ ref: "website-staging", label: "Website deployment", value: "invented-token", expectedVersion: 0, expectedRevision: null, environment: "Staging" });
      services.tasks.create({ id: "deploy-task", title: "Deploy the website to staging", prompt: "Deploy", repoId: null } as never);
      await services.secrets.commandFor({ task: "deploy-task" }).inject({ id: "deploy-1", reason: "Deploy the website to staging", cwd: at, argv: ["/bin/sh", "deploy.sh"], env: { DEPLOY_TOKEN: "website-staging" } } as never);
      const cards = (await (globalThis as Lab).secretsJourney.core.dispatch("inf:cards:list", [])) as { title: string }[];
      return cards[0]?.title as string;
    }, cwd);
    console.log("card", title);
    await runFromSearch(app, page, "settings.secrets");
    const section = settingsSection(page, "secrets");
    await pressKey(section.getByRole("button", { name: SECRETS_WORDS.waiting, exact: true }), "Enter");
    const card = shownCard(page, title);
    await expect(cardBody(page, title).locator("body")).toBeVisible();
    await app.evaluate(() => void ((globalThis as Lab).secretsJourney.empty = true));
    await runFromSearch(app, page, "focus.card-actions");
    await pressKey(card.getByRole("button", { name: SECRETS_WORDS.once, exact: true }), "Enter");
    await expect(cardBody(page, title).locator("[role=status], .secret-request-none").first()).toBeVisible();
    await page.waitForTimeout(800);
    console.log(await cardBody(page, title).locator(".secret-request").innerText());
    await windowShot(page, join(OUT, "use-card.png"));
    await pressKey(shownCard(page, title).getByRole("button", { name: SECRETS_WORDS.deny, exact: true }), "Enter");
    await expect(shownCard(page, title)).toHaveCount(0);
    await runFromSearch(app, page, "settings.secrets");
    await expect(section.getByText("Website deployment").first()).toBeVisible();
    await page.waitForTimeout(500);
    const notice = section.locator("[data-secrets-crew-off]");
    console.log("notice", await notice.count(), await notice.allInnerTexts());
    await windowShot(page, join(OUT, "settings-window.png"));
    await regionShot(section.locator(".fm-secrets").first(), join(OUT, "settings.png")).catch((e) => console.log(String(e)));
    if (process.env.LAB_HERO && (await notice.count())) {
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      console.log(await heroShot(app, page, { region: notice, anchors: [section.locator(".fm-secrets-heading").first(), section.locator(".fm-secrets-quiet").first()], name: "windows-empty-password", dir: OUT }));
    }
  } finally {
    await launched.close();
  }
});

test("secrets that need recovery", async () => {
  test.setTimeout(180_000);
  const custody = disposableCustody();
  const first = await ProtectedSecrets.open({ dir: join(scratchDir("lab1491-first-life-"), "secrets"), custody, environment: () => ({}), initialize: true });
  await first.putSecret("left-behind", "Left behind", Buffer.from("invented-left-behind-value"));
  const launched = await launchSecrets({ deviceScaleFactor: 2, leftCustody: custody.slots });
  const { app, page } = launched;
  try {
    await resizeWindow(app, page, SIZE);
    await app.evaluate(() => void ((globalThis as Lab).secretsJourney.empty = true));
    await pressKey(page.getByRole("button", { name: "Settings", exact: true }), "Enter");
    await pressKey(page.getByRole("tablist").first().getByRole("tab", { name: "Secrets", exact: true }), "Enter");
    const section = settingsSection(page, "secrets");
    const notice = section.locator(".fm-secrets-notice").first();
    await expect(notice).toBeVisible();
    await page.waitForTimeout(500);
    console.log("recovery", await notice.innerText());
    await windowShot(page, join(OUT, "recovery-window.png"));
    await regionShot(section.locator(".fm-secrets").first(), join(OUT, "recovery.png")).catch((e) => console.log(String(e)));
  } finally {
    await launched.close();
  }
});
