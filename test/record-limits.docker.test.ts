import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupEnvs, makeEnv, runCli } from "./support/cli.ts";
import { removeContainers } from "./support/docker.ts";
import { startNoise } from "./support/noise.ts";
import {
  dockerSandboxes,
  probeVideo,
  recordOn,
  recordStop,
  wait,
} from "./support/recording.ts";

describe("Proof video length and size limits", () => {
  const containers: string[] = [];

  afterEach(async () => {
    await removeContainers(containers);
    await cleanupEnvs();
  });

  const { create, recordingSandbox } = dockerSandboxes(containers);

  // Needs up to 7 min: a 3-minute Recording, then a build whose limit grows
  // by the Recording length (src/commands/record.ts:208-210).
  it("a 3-minute Recording with long pauses comes out under 30 s", {
    timeout: 420_000,
  }, async () => {
    // Given
    const { env, id, dir } = await recordingSandbox();
    const actions = [
      ["click", id, "720", "450", "--button", "right", "--pace", "fast"],
      ["key", id, "Escape", "--pace", "fast"],
      ["click", id, "720", "450", "--button", "right", "--pace", "fast"],
    ];
    for (const [index, action] of actions.entries()) {
      await runCli(env, ["mark", id, `step ${index + 1}`]);
      await runCli(env, action);
      // Real time: three 55 s stretches make the 3-minute Recording whose
      // length the test checks.
      await wait(55_000);
    }
    // When
    const result = await recordStop(env, id, join(dir, "proof.mp4"));
    // Then
    expect(result.exitCode, result.stderr).toBe(0);
    const probe = await probeVideo(
      env,
      id,
      "/run/proofbox/recordings/1/proof.mp4",
    );
    const duration = /Duration: (\d+):(\d+):(\d+\.\d+)/.exec(probe.stderr);
    const seconds =
      Number(duration?.[1]) * 3600 +
      Number(duration?.[2]) * 60 +
      Number(duration?.[3]);
    expect(seconds).toBeLessThan(30);
    expect(seconds).toBeGreaterThanOrEqual(9);
  });

  // Needs up to 5 min: 10 s of noise, then two encodes at lower quality to
  // fit --max-size.
  it("a Proof video over --max-size exits with its size and keeps the raw Recording", {
    timeout: 300_000,
  }, async () => {
    // Given
    const env = makeEnv({ docker: true });
    const id = await create(env);
    const noise = await startNoise(env, id);
    expect(noise.exitCode).toBe(0);
    const dir = await recordOn(env, id);
    // Real time: 10 s of noise fills the Recording past the 1 MB --max-size.
    await wait(10_000);
    // When
    const result = await recordStop(env, id, join(dir, "big.mp4"), [
      "--max-size",
      "1MB",
    ]);
    // Then
    expect(result.exitCode).toBe(125);
    expect(result.stderr.match(/trying lower quality/g)).toHaveLength(2);
    expect(result.stderr).toMatch(
      /Proof video is \d+\.\d MB at the lowest quality, over the 1\.0 MB Size limit/,
    );
    expect(existsSync(join(dir, "big.mp4"))).toBe(false);
    const raw = await runCli(env, [
      "exec",
      id,
      "--",
      "test",
      "-s",
      "/run/proofbox/recordings/1/raw.mkv",
    ]);
    expect(raw.exitCode).toBe(0);
  });
});
