import { join } from "node:path";
import { Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { ActionLogLine } from "../src/recording-helper.ts";
import { cleanupEnvs, makeEnv, runCli } from "./support/cli.ts";
import { removeContainers, sandboxUptime } from "./support/docker.ts";
import { startFlicker } from "./support/noise.ts";
import {
  dockerSandboxes,
  recordOn,
  recordStop,
  rightClickCentre,
  untilMenu,
  wait,
} from "./support/recording.ts";
import { readXev, startXev } from "./support/xev.ts";

describe("Marks and Still parts in the Proof video", () => {
  const containers: string[] = [];

  afterEach(async () => {
    await removeContainers(containers);
    await cleanupEnvs();
  });

  const { create, recordingSandbox } = dockerSandboxes(containers);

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
    // Given: a Wait mark, then the first Step mark with nothing between.
    // Step 0 keeps no Still part when Step marks follow, so nothing can
    // take the Wait mark.
    const { env, id, dir } = await recordingSandbox();
    const marked = await runCli(env, [
      "mark",
      id,
      "nobody waits here",
      "--wait",
    ]);
    expect(marked.exitCode, marked.stderr).toBe(0);
    await runCli(env, ["mark", id, "step 1: done"]);
    // When
    const result = await recordStop(env, id, join(dir, "proof.mp4"));
    // Then
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toContain(
      'proofbox: Wait mark "nobody waits here" found no free Still part before the first Step mark\n',
    );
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
});
