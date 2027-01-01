import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../../../tests/helpers/scratchDirs";
import { hostEnv } from "../../../hostEnv";
import { mintGcloudIdToken } from "./googleAuth";

/**
 * Real-subprocess integration tests for `mintGcloudIdToken`: runs a scratch
 * `gcloud` executable under `hostEnv()` to verify argument passing (omitting
 * `--audiences` by default and passing it when set) and missing-binary errors.
 */
describe("mintGcloudIdToken subprocess execution", () => {
  it("runs gcloud auth print-identity-token without --audiences by default and passes --audiences when set", async () => {
    const binDir = scratchDir("fake-gcloud-bin-");
    const gcloudPath = join(binDir, "gcloud");
    writeFileSync(
      gcloudPath,
      [
        "#!/usr/bin/env sh",
        'if [ "$1" = "auth" ] && [ "$2" = "print-identity-token" ]; then',
        '  if [ -n "$3" ]; then',
        '    echo "eyJ.aud-$3.sig"',
        "  else",
        '    echo "eyJ.default-user-token.sig"',
        "  fi",
        "  exit 0",
        "fi",
        'echo "unexpected args: $*" >&2',
        "exit 1",
      ].join("\n"),
      "utf8",
    );
    chmodSync(gcloudPath, 0o755);

    const env = { ...hostEnv(), PATH: `${binDir}:${hostEnv().PATH ?? ""}` };
    const defaultToken = await mintGcloudIdToken({ env });
    expect(defaultToken).toBe("eyJ.default-user-token.sig");

    const audienceToken = await mintGcloudIdToken({
      audience: "https://service.example.run.app",
      env,
    });
    expect(audienceToken).toBe("eyJ.aud---audiences=https://service.example.run.app.sig");

    await expect(
      mintGcloudIdToken({ env: { ...hostEnv(), PATH: scratchDir("empty-path-") } }),
    ).rejects.toThrow("Google Cloud CLI (gcloud) could not be found");
  });

  // Stated intent: INA-16 pass --impersonate-service-account + --audiences and ignore stderr warnings.
  it("passes --impersonate-service-account and --audiences and ignores gcloud stderr warnings", async () => {
    const binDir = scratchDir("fake-gcloud-impersonate-bin-");
    const gcloudPath = join(binDir, "gcloud");
    writeFileSync(
      gcloudPath,
      [
        "#!/usr/bin/env sh",
        'if [ "$1" = "auth" ] && [ "$2" = "print-identity-token" ]; then',
        '  echo "WARNING: This command is using service account impersonation." >&2',
        '  echo "eyJ.$3.$4.sig"',
        "  exit 0",
        "fi",
        "exit 1",
      ].join("\n"),
      "utf8",
    );
    chmodSync(gcloudPath, 0o755);

    const env = { ...hostEnv(), PATH: `${binDir}:${hostEnv().PATH ?? ""}` };
    const token = await mintGcloudIdToken({
      impersonateServiceAccount: "invoker@example-project.iam.gserviceaccount.com",
      audience: "https://service.example.run.app",
      env,
    });
    expect(token).toBe(
      "eyJ.--impersonate-service-account=invoker@example-project.iam.gserviceaccount.com.--audiences=https://service.example.run.app.sig",
    );
  });
});
