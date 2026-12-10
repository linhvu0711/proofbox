import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type CliEnv,
  cleanupEnvs,
  makeEnv,
  runCli,
  trackTempDir,
} from "./support/cli.ts";
import {
  deleteLiveSandbox,
  expectCatsUnder10s,
  expectQuietExec,
} from "./support/namespace-live.ts";
import { recordStop } from "./support/recording.ts";

// Real Namespace hosts cost money, so the describe makes one Linux host,
// shares it, and deletes it.

describe("Namespace Linux Provider over sshd", () => {
  let env: CliEnv;
  let id: string;

  beforeAll(async () => {
    env = makeEnv({ docker: true, namespace: true });
    const created = await runCli(env, [
      "create",
      "--os",
      "linux",
      "--provider",
      "namespace",
    ]);
    id = created.stdout.trim();
    expect(created.exitCode, created.stderr).toBe(0);
  });

  afterAll(async () => {
    await deleteLiveSandbox(env, id);
    cleanupEnvs();
  });

  it("cat of a 3.1 MB file ends 25 times in a row", async () => {
    // Given: the host from beforeAll and 3100000 ASCII bytes in /tmp/big
    // When, Then
    await expectCatsUnder10s(env, id, {
      bytes: 2325000,
      length: 3100000,
      timeout: 40_000,
    });
  });

  it("record stop after 25 Step marks gets its Proof video with no stall line", async () => {
    // Given: the host from beforeAll, a Recording with 25 Step marks
    const dir = mkdtempSync(join(tmpdir(), "proofbox-rec-"));
    trackTempDir(dir);
    const started = await runCli(env, ["record", "start", id]);
    expect(started.exitCode, started.stderr).toBe(0);
    for (let n = 1; n <= 25; n++) {
      const marked = await runCli(env, [
        "mark",
        id,
        `step ${n}: open the menu`,
      ]);
      expect(marked.exitCode, marked.stderr).toBe(0);
      await runCli(env, [
        "click",
        id,
        "720",
        "450",
        "--button",
        "right",
        "--pace",
        "fast",
      ]);
      await runCli(env, ["key", id, "Escape", "--pace", "fast"]);
    }
    // When
    const stopped = await recordStop(env, id, join(dir, "proof.mp4"), [], {
      timeout: 300_000,
    });
    // Then
    expect(stopped.exitCode, stopped.stderr).toBe(0);
    expect(stopped.stderr).not.toContain("sent no bytes");
    const bytes = readFileSync(join(dir, "proof.mp4"));
    expect(bytes.subarray(4, 8).toString("ascii")).toBe("ftyp");
  }, 900_000);

  it("exec sh -c 'exit 3' on Linux exits 3", async () => {
    // Given: the host from beforeAll
    // When
    const found = await runCli(env, ["exec", id, "--", "sh", "-c", "exit 3"]);
    // Then
    expect(found.exitCode).toBe(3);
  });

  it("Ctrl-C ends a Linux exec within 10 s", async () => {
    // Given: the host from beforeAll
    // When: Ctrl-C 5 s after a 600 s command starts
    const start = performance.now();
    await runCli(env, ["exec", id, "--", "sleep", "600"], {
      onSpawn: (interrupt) => {
        setTimeout(interrupt, 5000);
      },
    });
    const millis = performance.now() - start;
    // Then
    expect(millis).toBeLessThan(15000);
  });

  it("a quiet 600 s exec on Linux ends with exit 0", async () => {
    // Given: the host from beforeAll
    // When, Then
    await expectQuietExec(env, id);
  }, 720_000);
});
