import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { ActionLogLine } from "../src/pixel.ts";
import {
  type CliEnv,
  cleanupEnvs,
  makeEnv,
  makeSandbox,
  runCli,
  trackTempDir,
} from "./support/cli.ts";
import {
  containerOf,
  removeContainers,
  sandboxUptime,
} from "./support/docker.ts";
import { startFlicker, startNoise } from "./support/noise.ts";
import {
  probeVideo,
  recordStop,
  rightClickCentre,
} from "./support/recording.ts";
import { readXev, startXev } from "./support/xev.ts";

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

// The desktop menu shows as one more override-redirect window at the top
// level; fluxbox keeps two there, its toolbar and a 10x10 window off
// screen (P1). X has no event a shell can block on for it, so the
// Sandbox checks every 50 ms and the exec's exit is the signal.
const MENU_WINDOWS =
  "n=0; for w in $(xdotool search --onlyvisible --maxdepth 1 --name ''); do xwininfo -id \"$w\" | grep -q 'Override Redirect State: yes' && n=$((n+1)); done; echo \"$n\"";

const untilMenu = async (env: CliEnv, id: string, state: "open" | "closed") => {
  const result = await runCli(env, [
    "exec",
    id,
    "--",
    "sh",
    "-c",
    `until [ "$(${MENU_WINDOWS})" -eq ${state === "open" ? 3 : 2} ]; do sleep 0.05; done`,
  ]);
  expect(result.exitCode, result.stderr).toBe(0);
};

describe("Recording and the Proof video", () => {
  const containers: string[] = [];

  afterEach(async () => {
    await removeContainers(containers);
    cleanupEnvs();
  });

  const create = async (env: CliEnv) => {
    const id = await makeSandbox(env, "docker");
    containers.push(containerOf(id));
    return id;
  };

  // Starts a Recording on id as a test's setup, and gives a temp folder for
  // its Proof video. Throws when the start fails.
  const recordOn = async (env: CliEnv, id: string) => {
    const dir = mkdtempSync(join(tmpdir(), "proofbox-rec-"));
    trackTempDir(dir);
    const started = await runCli(env, ["record", "start", id]);
    if (started.exitCode !== 0) {
      throw new Error(
        `record start exited ${started.exitCode}: ${started.stderr}`,
      );
    }
    return dir;
  };

  // A Docker Sandbox with a Recording running, its env, and a temp folder for
  // its Proof video.
  const recordingSandbox = async () => {
    const env = makeEnv({ docker: true });
    const id = await create(env);
    const dir = await recordOn(env, id);
    return { env, id, dir };
  };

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

  it("mark cuts a Step label over 60 characters to its first 60 and warns", async () => {
    // Given
    const { env, id, dir } = await recordingSandbox();
    // When
    const marked = await runCli(env, [
      "mark",
      id,
      "step 1: open the settings page, then check that the new title shows the date",
    ]);
    await rightClickCentre(env, id);
    await untilMenu(env, id, "open");
    await runCli(env, ["key", id, "Escape", "--pace", "fast"]);
    await untilMenu(env, id, "closed");
    const result = await recordStop(env, id, join(dir, "proof.mp4"), [
      "--json",
    ]);
    // Then
    expect({
      code: marked.exitCode,
      stderr: marked.stderr,
      stdout: result.stdout,
    }).toEqual({
      code: 0,
      stderr:
        'proofbox: Step mark cut to 60 characters: "step 1: open the settings page, then check that the new titl"\n',
      stdout: `{"video":"${dir}/proof.mp4","screenshots":[{"step":1,"label":"step 1: open the settings page, then check that the new titl","path":"${dir}/proof-1.png"}]}\n`,
    });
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

  it("a Still part that a click ends has no label in the Proof video", async () => {
    // Given
    const { env, id, dir } = await recordingSandbox();
    await runCli(env, ["mark", id, "step 1: open the menu"]);
    // Real time: a Still part of 4 s or more before the next action
    // (src/proof/edit-plan.ts:225-226).
    await wait(6000);
    await rightClickCentre(env, id);
    await untilMenu(env, id, "open");
    await runCli(env, ["key", id, "Escape", "--pace", "fast"]);
    await untilMenu(env, id, "closed");
    // When
    const result = await recordStop(env, id, join(dir, "proof.mp4"));
    // Then
    expect(result.exitCode, result.stderr).toBe(0);
    const edit = await runCli(env, [
      "exec",
      id,
      "--",
      "cat",
      "/run/proofbox/recordings/1/edit.txt",
    ]);
    expect(edit.stdout).not.toContain("later");
  });

  it("a click that changes few pixels rings in the Proof video", async () => {
    // Given: fluxbox does nothing on a left click on the bare desktop, so
    // the click at 100,100 moves only the pointer
    const { env, id, dir } = await recordingSandbox();
    await runCli(env, ["mark", id, "step 1: open the menu"]);
    // Real time: a Still part of 4 s or more before the next action
    // (src/proof/edit-plan.ts:225-226).
    await wait(6000);
    await rightClickCentre(env, id);
    await untilMenu(env, id, "open");
    await runCli(env, ["key", id, "Escape", "--pace", "fast"]);
    // Real time: a still desktop before the click, so the click is the only
    // change in it (3 s freeze, images/linux/record.sh:134).
    await wait(6000);
    await runCli(env, ["mark", id, "step 2: click the bare desktop"]);
    await runCli(env, ["click", id, "100", "100"]);
    // Real time: the 0.8 s ring plays in full before the stop (src/proof/edit-
    // plan.ts:381).
    await wait(6000);
    // When
    const result = await recordStop(env, id, join(dir, "proof.mp4"));
    // Then: the ring at 100,100 is x 100 - 24 and y 100 + 72 - 24 in the
    // 1440 px wide Proof video
    expect(result.exitCode, result.stderr).toBe(0);
    const edit = await runCli(env, [
      "exec",
      id,
      "--",
      "cat",
      "/run/proofbox/recordings/1/edit.txt",
    ]);
    expect(edit.stdout).toContain("overlay=x=76:y=148");
  });

  it("a Still part that exec ends keeps its label in the Proof video", async () => {
    // Given
    const { env, id, dir } = await recordingSandbox();
    await runCli(env, ["mark", id, "step 1: open the menu"]);
    // Real time: a Still part of 4 s or more before the next action
    // (src/proof/edit-plan.ts:225-226).
    await wait(6000);
    // DISPLAY=:99 comes from images/linux/Dockerfile.
    await runCli(env, [
      "exec",
      id,
      "--",
      "xdotool",
      "mousemove",
      "720",
      "450",
      "click",
      "3",
    ]);
    await untilMenu(env, id, "open");
    await runCli(env, ["exec", id, "--", "xdotool", "key", "Escape"]);
    await untilMenu(env, id, "closed");
    // When
    const result = await recordStop(env, id, join(dir, "proof.mp4"));
    // Then
    expect(result.exitCode, result.stderr).toBe(0);
    const edit = await runCli(env, [
      "exec",
      id,
      "--",
      "cat",
      "/run/proofbox/recordings/1/edit.txt",
    ]);
    expect(edit.stdout).toMatch(/:text=» \d+ s later:expansion=none:/);
  });

  it("a Wait mark puts its reason on the label in the Proof video", async () => {
    // Given
    const { env, id, dir } = await recordingSandbox();
    await runCli(env, ["mark", id, "step 1: open the menu"]);
    // Real time: a Still part of 4 s or more before the next action
    // (src/proof/edit-plan.ts:225-226).
    await wait(6000);
    await runCli(env, ["mark", id, "waiting for the menu", "--wait"]);
    await rightClickCentre(env, id);
    await untilMenu(env, id, "open");
    await runCli(env, ["key", id, "Escape", "--pace", "fast"]);
    await untilMenu(env, id, "closed");
    // When
    const result = await recordStop(env, id, join(dir, "proof.mp4"));
    // Then
    expect(result.exitCode, result.stderr).toBe(0);
    const edit = await runCli(env, [
      "exec",
      id,
      "--",
      "cat",
      "/run/proofbox/recordings/1/edit.txt",
    ]);
    expect(edit.stdout).toMatch(
      /:text=» \d+ s later · waiting for the menu:expansion=none:/,
    );
  });

  it("record stop warns about a Wait mark that found no Still part", async () => {
    // Given
    const env = makeEnv({ docker: true });
    const id = await create(env);
    const flicker = await startFlicker(env, id);
    expect(flicker.exitCode).toBe(0);
    const dir = await recordOn(env, id);
    await runCli(env, ["mark", id, "step 1: open the menu"]);
    const marked = await runCli(env, [
      "mark",
      id,
      "nobody waits here",
      "--wait",
    ]);
    expect(marked.exitCode, marked.stderr).toBe(0);
    // The flicker page changes the screen every frame, so step 1 has no
    // Still part, however slow the calls are.
    await runCli(env, ["mark", id, "step 2: done"]);
    // When
    const result = await recordStop(env, id, join(dir, "proof.mp4"));
    // Then
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toContain(
      'proofbox: Wait mark "nobody waits here" found no free Still part in step 1\n',
    );
  });

  it("record stop names a Wait mark before the first Step mark", async () => {
    // Given
    const { env, id, dir } = await recordingSandbox();
    await rightClickCentre(env, id);
    await untilMenu(env, id, "open");
    // Real time: the Still part before the click ends 1 s after the
    // menu's motion starts (src/proof/edit-plan.ts:250), so a Wait mark
    // sent sooner takes it.
    await wait(1000);
    const marked = await runCli(env, [
      "mark",
      id,
      "nobody waits here",
      "--wait",
    ]);
    expect(marked.exitCode, marked.stderr).toBe(0);
    await runCli(env, ["key", id, "Escape", "--pace", "fast"]);
    // When Step marks follow, step 0 keeps no tail Still part, so the
    // still after the click cannot take the Wait mark.
    await runCli(env, ["mark", id, "step 1: done"]);
    await untilMenu(env, id, "closed");
    // When
    const result = await recordStop(env, id, join(dir, "proof.mp4"));
    // Then
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toContain(
      'proofbox: Wait mark "nobody waits here" found no free Still part before the first Step mark\n',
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

  it("click --mark puts the caption and the click ring in the Proof video", async () => {
    // Given: as "a click that changes few pixels rings in the Proof video",
    // with each Step mark set by the fast click that starts its step
    const { env, id, dir } = await recordingSandbox();
    await rightClickCentre(env, id, ["--mark", "step 1: open the menu"]);
    await untilMenu(env, id, "open");
    await runCli(env, ["key", id, "Escape", "--pace", "fast"]);
    // Real time: a Still part of 3 s or more in the tail of step 1
    // (images/linux/record.sh:134).
    await wait(6000);
    await runCli(env, [
      "click",
      id,
      "100",
      "100",
      "--pace",
      "fast",
      "--mark",
      "step 2: click the bare desktop",
    ]);
    // Real time: the 0.8 s ring plays in full before the stop (src/proof/edit-
    // plan.ts:381).
    await wait(6000);
    // When
    const result = await recordStop(env, id, join(dir, "proof.mp4"));
    // Then
    expect(result.exitCode, result.stderr).toBe(0);
    const edit = await runCli(env, [
      "exec",
      id,
      "--",
      "cat",
      "/run/proofbox/recordings/1/edit.txt",
    ]);
    const window = (pattern: RegExp) => {
      const match = pattern.exec(edit.stdout);
      return match === null ? undefined : [Number(match[1]), Number(match[2])];
    };
    const caption = window(
      /caption-2\.txt[^,]*:enable='between\(t,([\d.]+),([\d.]+)\)'/,
    );
    const ring = window(
      /overlay=x=76:y=148:enable='between\(t,([\d.]+),([\d.]+)\)'/,
    );
    // The fast click can share its Step mark's 10 ms tick, so the ring must
    // still play while step 2's caption shows.
    expect(
      caption !== undefined &&
        ring !== undefined &&
        (caption[0] ?? 0) <= (ring[0] ?? 0) &&
        (ring[1] ?? 0) <= (caption[1] ?? 0),
      edit.stdout,
    ).toBe(true);
  });

  it("click --mark off the screen keeps the Step mark and is refused as click is", async () => {
    // Given
    const { env, id, dir } = await recordingSandbox();
    // When
    const refused = await runCli(env, [
      "click",
      id,
      "1440",
      "100",
      "--mark",
      "step 1: off the screen",
    ]);
    await rightClickCentre(env, id);
    await untilMenu(env, id, "open");
    await runCli(env, ["key", id, "Escape", "--pace", "fast"]);
    await untilMenu(env, id, "closed");
    const stopped = await recordStop(env, id, join(dir, "proof.mp4"), [
      "--json",
    ]);
    // Then
    expect({
      code: refused.exitCode,
      stderr: refused.stderr,
      stopCode: stopped.exitCode,
      stdout: stopped.stdout,
    }).toEqual({
      code: 125,
      stderr:
        "Point 1440,100 is outside the screen (1440x900); use x 0 to 1439 and y 0 to 899\n",
      stopCode: 0,
      stdout: `{"video":"${dir}/proof.mp4","screenshots":[{"step":1,"label":"step 1: off the screen","path":"${dir}/proof-1.png"}]}\n`,
    });
  });

  it("click --mark with no Recording is refused and does not click", async () => {
    // Given
    const env = makeEnv({ docker: true });
    const id = await create(env);
    await startXev(env, id);
    // When
    const result = await runCli(env, [
      "click",
      id,
      "700",
      "400",
      "--mark",
      "step 1",
    ]);
    // Then
    const events = await readXev(env, id);
    expect({
      code: result.exitCode,
      stderr: result.stderr,
      presses: events.filter((event) => event.type === "ButtonPress").length,
    }).toEqual({
      code: 125,
      stderr: `No Recording is running on ${id}; run record start first\n`,
      presses: 0,
    });
  });

  it("every action takes --mark and record stop --json names each Step label", async () => {
    // Given
    const { env, id, dir } = await recordingSandbox();
    const steps = [
      [
        "click",
        id,
        "720",
        "450",
        "--button",
        "right",
        "--mark",
        "step 1: click",
      ],
      ["key", id, "Escape", "--mark", "step 2: key"],
      ["type", id, "hi", "--mark", "step 3: type"],
      ["scroll", id, "700", "400", "down", "--mark", "step 4: scroll"],
      ["drag", id, "100", "100", "300", "300", "--mark", "step 5: drag"],
    ];
    const codes: number[] = [];
    for (const step of steps) {
      const done = await runCli(env, [...step, "--pace", "fast"]);
      codes.push(done.exitCode);
    }
    // When
    const result = await recordStop(env, id, join(dir, "proof.mp4"), [
      "--json",
    ]);
    // Then
    expect({ codes, stdout: result.stdout }).toEqual({
      codes: [0, 0, 0, 0, 0],
      stdout: `{"video":"${dir}/proof.mp4","screenshots":[{"step":1,"label":"step 1: click","path":"${dir}/proof-1.png"},{"step":2,"label":"step 2: key","path":"${dir}/proof-2.png"},{"step":3,"label":"step 3: type","path":"${dir}/proof-3.png"},{"step":4,"label":"step 4: scroll","path":"${dir}/proof-4.png"},{"step":5,"label":"step 5: drag","path":"${dir}/proof-5.png"}]}\n`,
    });
  });

  it("mark with no Recording is refused", async () => {
    // Given
    const env = makeEnv({ docker: true });
    const id = await create(env);
    // When
    const result = await runCli(env, ["mark", id, "step 1"]);
    // Then
    expect(result.exitCode).toBe(125);
    expect(result.stderr).toBe(
      `No Recording is running on ${id}; run record start first\n`,
    );
  });

  it("mark --wait with no Recording is refused", async () => {
    // Given
    const env = makeEnv({ docker: true });
    const id = await create(env);
    // When
    const result = await runCli(env, ["mark", id, "waiting", "--wait"]);
    // Then
    expect(result.exitCode).toBe(125);
    expect(result.stderr).toBe(
      `No Recording is running on ${id}; run record start first\n`,
    );
  });

  it("a Wait mark is in the Action log with its reason", async () => {
    // Given
    const { env, id } = await recordingSandbox();
    await runCli(env, ["exec", id, "--", "xdotool", "mousemove", "720", "450"]);
    const reason = String.raw`it's "quoted" \ done`;
    // When
    const marked = await runCli(env, ["mark", id, reason, "--wait"]);
    // Then
    expect(marked.exitCode, marked.stderr).toBe(0);
    const cat = await runCli(env, [
      "exec",
      id,
      "--",
      "cat",
      "/run/proofbox/action-log.jsonl",
    ]);
    const last = cat.stdout.trim().split("\n").at(-1) ?? "";
    const { t: _t, ...rest } = Schema.decodeUnknownSync(
      Schema.parseJson(ActionLogLine),
    )(last);
    expect(rest).toEqual({ kind: "wait", x: 720, y: 450, reason });
  });

  it("a Step mark's time is on the Sandbox's uptime clock", async () => {
    // Given
    const { env, id } = await recordingSandbox();
    const before = await sandboxUptime(env, id);
    // When
    const marked = await runCli(env, ["mark", id, "step 1: look"]);
    const after = await sandboxUptime(env, id);
    // Then
    expect(marked.exitCode, marked.stderr).toBe(0);
    const cat = await runCli(env, [
      "exec",
      id,
      "--",
      "cat",
      "/run/proofbox/action-log.jsonl",
    ]);
    const last = Schema.decodeUnknownSync(Schema.parseJson(ActionLogLine))(
      cat.stdout.trim().split("\n").at(-1) ?? "",
    );
    expect(last.kind).toBe("mark");
    expect(last.t).toBeGreaterThanOrEqual(before - 0.01);
    expect(last.t).toBeLessThanOrEqual(after + 0.01);
  });

  it("a Wait mark starts no step and saves no Proof screenshot", async () => {
    // Given
    const { env, id, dir } = await recordingSandbox();
    const out = join(dir, "proof.mp4");
    await runCli(env, ["mark", id, "step 1: open the menu"]);
    await rightClickCentre(env, id);
    await untilMenu(env, id, "open");
    await runCli(env, ["mark", id, "waiting for the menu", "--wait"]);
    // When
    const result = await recordStop(env, id, out);
    // Then
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe(`${out}\n${join(dir, "proof-1.png")}\n`);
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
