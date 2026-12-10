import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupEnvs, makeEnv, runCli, trackTempDir } from "./support/cli.ts";
import { removeContainers } from "./support/docker.ts";
import {
  dockerSandboxes,
  probeVideo,
  recordStop,
  rightClickCentre,
  untilMenu,
  wait,
} from "./support/recording.ts";

describe("Recording and the Proof video", () => {
  const containers: string[] = [];

  afterEach(async () => {
    await removeContainers(containers);
    await cleanupEnvs();
  });

  const { create, recordingSandbox } = dockerSandboxes(containers);

  it("record start then record stop --out downloads an H.264 MP4 with the index first", async () => {
    // Given
    const { env, id, dir } = await recordingSandbox();
    await rightClickCentre(env, id);
    await untilMenu(env, id, "open");
    // When
    const result = await recordStop(env, id, join(dir, "proof.mp4"));
    // Then
    expect(result.exitCode, result.stderr).toBe(0);
    const out = join(dir, "proof.mp4");
    expect(result.stdout).toBe(`${out}\n`);
    const bytes = readFileSync(out);
    expect(bytes.subarray(4, 8).toString("ascii")).toBe("ftyp");
    expect(bytes.indexOf("moov")).toBeLessThan(bytes.indexOf("mdat"));
    const probe = await probeVideo(
      env,
      id,
      "/run/proofbox/recordings/1/proof.mp4",
    );
    expect(probe.stderr).toContain("h264 (High)");
    expect(probe.stderr).toContain("yuv420p");
  });

  it("each mark gives a caption bar above the picture, so the video grows to 1440x972", async () => {
    // Given
    const { env, id, dir } = await recordingSandbox();
    await runCli(env, ["mark", id, "step 1: open the menu"]);
    await rightClickCentre(env, id);
    await untilMenu(env, id, "open");
    await runCli(env, ["mark", id, "step 2: close the menu"]);
    await runCli(env, ["key", id, "Escape", "--pace", "fast"]);
    await untilMenu(env, id, "closed");
    // When
    const result = await recordStop(env, id, join(dir, "proof.mp4"));
    // Then
    expect(result.exitCode, result.stderr).toBe(0);
    const probe = await probeVideo(
      env,
      id,
      "/run/proofbox/recordings/1/proof.mp4",
    );
    expect(probe.stderr).toContain("1440x972");
  });

  it("each mark saves a full-size Proof screenshot next to the video", async () => {
    // Given
    const { env, id, dir } = await recordingSandbox();
    await runCli(env, ["mark", id, "step 1: open the menu"]);
    await rightClickCentre(env, id);
    await untilMenu(env, id, "open");
    await runCli(env, ["mark", id, "step 2: close the menu"]);
    await runCli(env, ["key", id, "Escape", "--pace", "fast"]);
    await untilMenu(env, id, "closed");
    // When
    const result = await recordStop(env, id, join(dir, "proof.mp4"));
    // Then
    expect(result.exitCode, result.stderr).toBe(0);
    const out = join(dir, "proof.mp4");
    const shot1 = join(dir, "proof-1.png");
    const shot2 = join(dir, "proof-2.png");
    expect(result.stdout).toBe(`${out}\n${shot1}\n${shot2}\n`);
    for (const path of [shot1, shot2]) {
      const png = readFileSync(path);
      expect(png.readUInt32BE(16)).toBe(1440);
      expect(png.readUInt32BE(20)).toBe(900);
    }
    expect(Buffer.compare(readFileSync(shot1), readFileSync(shot2))).not.toBe(
      0,
    );
  });

  it("record stop --json names the video and each Proof screenshot with its Step label", async () => {
    // Given
    const { env, id, dir } = await recordingSandbox();
    await runCli(env, ["mark", id, "step 1: open the menu"]);
    await rightClickCentre(env, id);
    await untilMenu(env, id, "open");
    await runCli(env, ["mark", id, "step 2: close the menu"]);
    await runCli(env, ["key", id, "Escape", "--pace", "fast"]);
    await untilMenu(env, id, "closed");
    // When
    const result = await recordStop(env, id, join(dir, "proof.mp4"), [
      "--json",
    ]);
    // Then
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe(
      `{"video":"${dir}/proof.mp4","screenshots":[{"step":1,"label":"step 1: open the menu","path":"${dir}/proof-1.png"},{"step":2,"label":"step 2: close the menu","path":"${dir}/proof-2.png"}]}\n`,
    );
  });

  it("record stop --json with no Step marks gives an empty screenshots list", async () => {
    // Given
    const { env, id, dir } = await recordingSandbox();
    await rightClickCentre(env, id);
    await untilMenu(env, id, "open");
    // When
    const result = await recordStop(env, id, join(dir, "proof.mp4"), [
      "--json",
    ]);
    // Then
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe(
      `{"video":"${dir}/proof.mp4","screenshots":[]}\n`,
    );
  });

  it("record stop --json with no Recording started leaves stdout empty and exits 125", async () => {
    // Given: a Sandbox with no record start
    const env = makeEnv({ docker: true });
    const id = await create(env);
    const dir = mkdtempSync(join(tmpdir(), "proofbox-rec-"));
    trackTempDir(dir);
    // When
    const result = await recordStop(env, id, join(dir, "proof.mp4"), [
      "--json",
    ]);
    // Then
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      `No Recording is running on ${id}; run record start first\n`,
    );
    expect(result.exitCode).toBe(125);
  });

  it("record stop --discard downloads nothing and keeps the raw Recording and the Action log", async () => {
    // Given
    const { env, id, dir } = await recordingSandbox();
    await rightClickCentre(env, id);
    await untilMenu(env, id, "open");
    // When
    const result = await runCli(env, ["record", "stop", id, "--discard"]);
    // Then
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "proofbox: discarded the Recording; nothing was downloaded. The raw Recording stays at /run/proofbox/recordings/1/raw.mkv\n",
    );
    expect(readdirSync(dir)).toEqual([]);
    const raw = await runCli(env, [
      "exec",
      id,
      "--",
      "test",
      "-s",
      "/run/proofbox/recordings/1/raw.mkv",
    ]);
    expect(raw.exitCode).toBe(0);
    const log = await runCli(env, [
      "exec",
      id,
      "--",
      "cat",
      "/run/proofbox/action-log.jsonl",
    ]);
    expect(log.stdout).toContain('"kind":"click"');
  });

  it("record stop --discard --json names the raw Recording it kept", async () => {
    // Given
    const { env, id } = await recordingSandbox();
    await rightClickCentre(env, id);
    await untilMenu(env, id, "open");
    // When
    const result = await runCli(env, [
      "record",
      "stop",
      id,
      "--discard",
      "--json",
    ]);
    // Then
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe(
      '{"discarded":true,"raw":"/run/proofbox/recordings/1/raw.mkv"}\n',
    );
    expect(result.stderr).toBe(
      "proofbox: discarded the Recording; nothing was downloaded. The raw Recording stays at /run/proofbox/recordings/1/raw.mkv\n",
    );
  });

  it("with FORCE_COLOR=1 record start and mark print ✔ lines", async () => {
    // Given
    const env = makeEnv({ docker: true });
    const id = await create(env);
    const set = { FORCE_COLOR: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1" };
    // When
    const stderrs: string[] = [];
    for (const args of [
      ["record", "start", id],
      ["mark", id, "login done"],
      ["mark", id, "loading the page", "--wait"],
    ]) {
      stderrs.push((await runCli(env, args, { set })).stderr);
    }
    // Then
    expect(stderrs).toEqual([
      `✔ Recording started\n  stop it with proofbox record stop ${id} --out proof.mp4\n`,
      '✔ Step mark "login done"\n',
      '✔ Wait mark "loading the page"\n',
    ]);
  });

  it("record start twice is refused", async () => {
    // Given
    const env = makeEnv({ docker: true });
    const id = await create(env);
    const started = await runCli(env, ["record", "start", id]);
    expect(started.exitCode).toBe(0);
    // When
    const result = await runCli(env, ["record", "start", id]);
    // Then
    expect(result.exitCode).toBe(125);
    expect(result.stderr).toBe(
      `A Recording is already running on ${id}; run record stop first\n`,
    );
  });

  it("record stop with no Recording is refused", async () => {
    // Given
    const env = makeEnv({ docker: true });
    const id = await create(env);
    const dir = mkdtempSync(join(tmpdir(), "proofbox-rec-"));
    trackTempDir(dir);
    // When
    const result = await recordStop(env, id, join(dir, "p.mp4"));
    // Then
    expect(result.exitCode).toBe(125);
    expect(result.stderr).toBe(
      `No Recording is running on ${id}; run record start first\n`,
    );
    expect(readdirSync(dir)).toEqual([]);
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
    // (src/commands/record.ts:224).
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
    // (src/commands/record.ts:224).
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

  it("record stop prints progress on stderr while it builds", async () => {
    // Given
    const { env, id, dir } = await recordingSandbox();
    await rightClickCentre(env, id);
    await untilMenu(env, id, "open");
    // When
    const result = await recordStop(env, id, join(dir, "proof.mp4"));
    // Then
    expect(result.exitCode, result.stderr).toBe(0);
    expect(
      result.stderr.startsWith("proofbox: building the Proof video\n"),
    ).toBe(true);
    expect(result.stdout).toBe(`${join(dir, "proof.mp4")}\n`);
  });

  it("with FORCE_COLOR=1 record stop names the Proof video size and each Proof screenshot", async () => {
    // Given
    const { env, id, dir } = await recordingSandbox();
    await runCli(env, ["mark", id, "login done"]);
    await rightClickCentre(env, id);
    await untilMenu(env, id, "open");
    // When
    const result = await recordStop(env, id, join(dir, "proof.mp4"), [], {
      set: { FORCE_COLOR: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1" },
    });
    // Then
    expect(
      result.stderr
        .split("\n")
        .filter((line) => line.startsWith("  Proof"))
        .map((line) => line.replace(/\d+\.\d MB of/, "<n> MB of")),
    ).toEqual([
      `  Proof video ${dir}/proof.mp4, <n> MB of the 10.0 MB Size limit`,
      `  Proof screenshot ${dir}/proof-1.png, Step 1 "login done"`,
    ]);
  });

  it("record stop --out into a missing folder says it could not write the file", async () => {
    // Given
    const { env, id, dir } = await recordingSandbox();
    await rightClickCentre(env, id);
    await untilMenu(env, id, "open");
    // When
    const out = join(dir, "missing", "proof.mp4");
    const result = await recordStop(env, id, out);
    // Then
    expect(result.exitCode).toBe(125);
    const lines = result.stderr.split("\n").filter((line) => line !== "");
    const last = lines[lines.length - 1] ?? "";
    expect(last.startsWith(`Could not write ${out}: `)).toBe(true);
    expect(last.endsWith(". Check the folder exists and try again.")).toBe(
      true,
    );
    for (const line of lines) {
      expect(line.includes("Error:")).toBe(false);
      expect(line.startsWith("    at ")).toBe(false);
    }
    expect(readdirSync(dir)).toEqual([]);
  });
});
