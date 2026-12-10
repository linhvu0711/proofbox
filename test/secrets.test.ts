import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { withSandboxEnv } from "../src/sandbox-file.ts";
import { cleanupEnvs, trackTempDir } from "./support/cli.ts";

describe("Secrets", () => {
  afterEach(cleanupEnvs);

  it("withSandboxEnv keeps a Secret out of an xtrace log", () => {
    // Given
    const dir = mkdtempSync(join(tmpdir(), "proofbox-secrets-"));
    trackTempDir(dir);
    const file = join(dir, "env");
    writeFileSync(file, "export API_TOKEN='pb-secret-7f3a91'\n", {
      mode: 0o600,
    });
    const argv = withSandboxEnv(
      { setupEnv: join(dir, "setup-env"), secrets: file },
      ["sh", "-c", 'printf %s "$API_TOKEN"'],
    );
    // When
    const run = spawnSync("sh", ["-x", ...argv.slice(1)], {
      encoding: "utf8",
    });
    // Then
    expect(run.status).toBe(0);
    expect(run.stdout).toBe("pb-secret-7f3a91");
    expect(run.stderr).not.toContain("pb-secret-7f3a91");
  });
});
