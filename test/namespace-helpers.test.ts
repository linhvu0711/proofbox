import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cleanupEnvs, runNodeEntry, trackTempDir } from "./support/cli.ts";
import { startFakeNamespace } from "./support/fake-namespace-api.ts";

const TOKEN =
  "nsct_eyJhbGciOiJub25lIn0.eyJ0ZW5hbnRfaWQiOiJ0bnRfdGVzdCIsImV4cCI6MzI1MDM2ODAwMDB9.sig";

const INSTANCE = "abc123def4567";

const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "proofbox-helpers-"));
  trackTempDir(dir);
  return dir;
};

// A name's Max-life cap file, holding the epoch second it ends.
const capFile = (runtime: string, name: string, at: number) =>
  writeFileSync(join(runtime, `ns-${name}.max-life`), `${at}\n`, {
    mode: 0o600,
  });

// Runs a helper entry against a fake Namespace API, with a Max-life cap
// file one hour ahead, and logs in by the env token or by a saved login.
const runMain = async (
  script: string,
  args: ReadonlyArray<string>,
  login: "env" | "saved",
) => {
  const ns = await startFakeNamespace(() => ({ json: {} }));
  const runtime = tempDir();
  const home = tempDir();
  capFile(runtime, `us:${INSTANCE}`, Math.floor(Date.now() / 1000) + 3600);
  if (login === "saved") {
    const logins = join(home, ".config", "proofbox", "logins.json");
    mkdirSync(dirname(logins), { recursive: true });
    writeFileSync(
      logins,
      `${JSON.stringify({
        namespace: {
          way: "token",
          token: TOKEN,
          account: "tnt_test",
          expiresAt: "3000-01-01T00:00:00.000Z",
          region: "us",
        },
      })}\n`,
      { mode: 0o600 },
    );
  }
  const env: Record<string, string | undefined> = {
    ...process.env,
    PROOFBOX_RUNTIME_DIR: runtime,
    PROOFBOX_NAMESPACE_COMPUTE_URL: ns.url,
    HOME: home,
  };
  if (login === "env") {
    env.PROOFBOX_NAMESPACE_TOKEN = TOKEN;
  } else {
    delete env.PROOFBOX_NAMESPACE_TOKEN;
  }
  const result = await runNodeEntry(script, args, { env, timeout: 60_000 })
    .result;
  await ns.close();
  return { result, calls: ns.calls };
};

afterAll(cleanupEnvs);

describe("Namespace helpers", () => {
  it("extend-main on the env login pushes the deadline through the API", async () => {
    const { result, calls } = await runMain(
      "src/namespace/extend-main.ts",
      ["us", INSTANCE, "60"],
      "env",
    );
    expect(result).toMatchObject({ exitCode: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      region: "us",
      method: "ExtendInstance",
      body: { instanceId: INSTANCE, ensureMinimum: "60s" },
      authorization: `Bearer ${TOKEN}`,
    });
  });

  it("expire-main on a saved login destroys the host through the API", async () => {
    const { result, calls } = await runMain(
      "src/namespace/expire-main.ts",
      ["us", INSTANCE, `${Math.floor(Date.now() / 1000)}`],
      "saved",
    );
    expect(result).toMatchObject({ exitCode: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      region: "us",
      method: "DestroyInstance",
      body: { instanceId: INSTANCE },
      authorization: `Bearer ${TOKEN}`,
    });
  });
  it("extend-main with a zero seconds argument makes no API call", async () => {
    // Given: a fake Namespace API, a cap file one hour ahead, the env login
    // When
    const { result, calls } = await runMain(
      "src/namespace/extend-main.ts",
      ["us", INSTANCE, "0"],
      "env",
    );
    // Then
    expect({ exitCode: result.exitCode, calls: calls.length }).toEqual({
      exitCode: 0,
      calls: 0,
    });
  });

  it("expire-main with a time that is not a number makes no API call", async () => {
    // Given: a fake Namespace API, a saved login, a cap file one hour ahead
    // When
    const { result, calls } = await runMain(
      "src/namespace/expire-main.ts",
      ["us", INSTANCE, "soon"],
      "saved",
    );
    // Then
    expect({ exitCode: result.exitCode, calls: calls.length }).toEqual({
      exitCode: 0,
      calls: 0,
    });
  });
});
