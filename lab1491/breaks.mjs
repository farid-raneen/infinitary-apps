// Breaks the guarded behavior one way at a time in this throwaway clone, runs the tests that should notice, restores.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
const A = "src/main/host/windowsAccount.ts", F = "src/main/host/windowsFreshAuthentication.ts";
const unit = ["src/main/host/windowsAccount.test.ts", "src/main/host/windowsFreshAuthentication.test.ts"];
const card = ["src/core/secrets/settings.cannotConfirm.test.ts"], page = ["tests/browser/secrets-crew-off-way-out.test.tsx"], back = ["tests/browser/secrets-windows-password-set.test.tsx"];
const breaks = [
  ["every PC can confirm, as before the change", F, "available: async () => !(await lacksPassword()),", "available: async () => true,", unit],
  ["Hello is not asked first", F, "if (availability !== undefined && !PASSWORD_INSTEAD.has(availability)) return false;\n    return passwordIsEmpty", "return passwordIsEmpty", unit],
  ["no limit on failed sign-ins", A, "if (!leavesHalf(account)) return false;", "", unit],
  ["the limit counts from before the try", A, "(failedSignIns + 1) * 2 <= lockedAfter", "failedSignIns * 2 <= lockedAfter", unit],
  ["a changed password is not read again", A, /if \(known && Math\.abs[^\n]*\n/, "if (known)\n", unit],
  ["1327 read as a set password", A, "error === 0 || error === ACCOUNT_RESTRICTION", "error === 0", unit],
  ["the card keeps its Linux words", "src/core/secrets/settings.ts", `const noPassword = where === "nowhere" && (await owner.protected.lacksPassword());`, "const noPassword = false;", card],
  ["the view leaves the missing password out", "src/core/secrets/settings.ts", "...(noPassword ? { noPassword: true as const } : {}),", "", card],
  ["a press says to allow from no named device", "src/core/secrets/approvalCard.ts", `if (where === "nowhere") return undefined;`, "", card],
  ["Settings keeps the other way out", "src/renderer/src/settings/SecretsTab.tsx", /view\.noPassword\n/g, "false\n", page],
  ["the notice is not read again on the way back", "src/renderer/src/settings/SecretsTab.tsx", `window.addEventListener("focus", back);`, "", back],
  ["Move keeps the store's old answer", "src/renderer/src/settings/SecretsTab.tsx", "useShellStore.setState({ secretsCrewOff: secretsCrewOff(next) });", "", back],
];
for (const [name, file, from, to, tests] of breaks) {
  const before = readFileSync(file, "utf8");
  const after = typeof from === "string" ? before.replace(from, () => to) : before.replace(from, () => to);
  if (after === before) { console.log(`### ${name}: NOT APPLIED`); continue; }
  writeFileSync(file, after);
  const run = spawnSync("pnpm", ["test", ...tests], { encoding: "utf8" });
  writeFileSync(file, before);
  const out = (run.stdout + run.stderr).replace(/\u001b\[[0-9;]*m/g, "");
  console.log(`### ${name}: ${run.status === 0 ? "STILL PASSES" : "fails"}`);
  console.log(out.split("\n").filter((l) => /FAIL|AssertionError|Tests /.test(l)).slice(0, 12).join("\n"));
}
console.log(execFileSync("git", ["status", "--short"], { encoding: "utf8" }) || "restored");
