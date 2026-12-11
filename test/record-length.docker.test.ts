import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupEnvs, runCli } from "./support/cli.ts";
import { removeContainers } from "./support/docker.ts";
import {
  dockerSandboxes,
  probeVideo,
  recordStop,
  wait,
} from "./support/recording.ts";

describe("Proof video length", () => {
  const containers: string[] = [];

  afterEach(async () => {
    await removeContainers(containers);
    await cleanupEnvs();
  });

  const { recordingSandbox } = dockerSandboxes(containers);

  // Needs up to 7 min: a 3-minute Recording, then a build whose limit grows
  // by the Recording length (src/commands/record.ts, buildLimit).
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

  it("a Recording where typing changed nothing on screen makes a video", async () => {
    // Given: no window shows the letters
    const { env, id, dir } = await recordingSandbox();
    await runCli(env, ["type", id, "abcdefghijklmnopqrstuvwxyzabcdefghijklmn"]);
    // When
    const result = await recordStop(env, id, join(dir, "typing.mp4"));
    // Then
    expect(result.exitCode, result.stderr).toBe(0);
  });

  it("a still Recording with only a Step mark makes a video and its Proof screenshot", async () => {
    // Given: nothing moves on screen, and one Step mark inside the Recording
    const { env, id, dir } = await recordingSandbox();
    await runCli(env, ["mark", id, "step 1: read the page"]);
    // Real time: the screen stays still for 5 s, over the 3 s freeze check
    // (images/linux/record.sh:134).
    await wait(5000);
    const out = join(dir, "still.mp4");
    // When
    const result = await recordStop(env, id, out);
    // Then
    const probe = await probeVideo(
      env,
      id,
      "/run/proofbox/recordings/1/proof.mp4",
    );
    const shot = readFileSync(join(dir, "still-1.png"));
    expect({
      exitCode: result.exitCode,
      stdout: result.stdout,
      video: /Stream #0:0.*: Video: h264/.test(probe.stderr),
      shot: [shot.readUInt32BE(16), shot.readUInt32BE(20)],
    }).toEqual({
      exitCode: 0,
      stdout: `${out}\n${join(dir, "still-1.png")}\n`,
      video: true,
      shot: [1440, 900],
    });
  });

  it("a still Recording with only a Wait mark makes a video", async () => {
    // Given: nothing moves on screen, and one Wait mark inside the Recording
    const { env, id, dir } = await recordingSandbox();
    await runCli(env, ["mark", id, "Wait for the page", "--wait"]);
    // Real time: the screen stays still for 5 s, over the 3 s freeze check
    // (images/linux/record.sh:134).
    await wait(5000);
    const out = join(dir, "still.mp4");
    // When
    const result = await recordStop(env, id, out);
    // Then
    const probe = await probeVideo(
      env,
      id,
      "/run/proofbox/recordings/1/proof.mp4",
    );
    expect({
      exitCode: result.exitCode,
      stdout: result.stdout,
      video: /Stream #0:0.*: Video: h264/.test(probe.stderr),
    }).toEqual({
      exitCode: 0,
      stdout: `${out}\n`,
      video: true,
    });
  });

  it("a Recording where nothing changed on screen makes no video", async () => {
    // Given
    const { env, id, dir } = await recordingSandbox();
    // Real time: a Recording over 3 s where nothing changes
    // (src/proof/proof-edit.ts, shortCheck).
    await wait(6000);
    // When
    const result = await recordStop(env, id, join(dir, "still.mp4"));
    // Then
    expect(result.exitCode).toBe(125);
    expect(result.stderr).toBe(
      "proofbox: building the Proof video\n" +
        `Recording on ${id}: nothing changed on screen, so no Proof video was made. The raw Recording stays at /run/proofbox/recordings/1/raw.mkv; check the app is on screen, or set a mark if the screen should stay still, and record again.\n`,
    );
    expect(readdirSync(dir)).toEqual([]);
  });

  it("a Recording under 3 s where nothing changed is still refused", async () => {
    // Given
    const { env, id, dir } = await recordingSandbox();
    // Real time: a Recording of about 2 s, under the 3 s check
    // (src/proof/proof-edit.ts, shortCheck).
    await wait(2000);
    // When
    const result = await recordStop(env, id, join(dir, "still.mp4"));
    // Then
    expect(result.exitCode).toBe(125);
    expect(result.stderr).toBe(
      "proofbox: building the Proof video\n" +
        `Recording on ${id}: nothing changed on screen, so no Proof video was made. The raw Recording stays at /run/proofbox/recordings/1/raw.mkv; check the app is on screen, or set a mark if the screen should stay still, and record again.\n`,
    );
    expect(readdirSync(dir)).toEqual([]);
  });
});
