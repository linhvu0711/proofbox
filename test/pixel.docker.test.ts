import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { ActionLogLine } from "../src/recording-helper.ts";
import {
  type CliEnv,
  cleanupEnvs,
  makeEnv,
  makeSandbox,
  runCli,
  sandboxUptime,
  trackTempDir,
} from "./support/cli.ts";
import { containerOf, docker } from "./support/docker.ts";
import { readXev, startXev, type XevEvent } from "./support/xev.ts";

const LETTERS_59 =
  "abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz0123456";

// fluxbox shows its 1438x18 toolbar last, after it writes its files and
// sets the desktop (P2). X has no event a shell can block on, so the
// Sandbox checks every 50 ms and the loop's end is the signal.
const FLUXBOX_READY =
  "until xwininfo -root -tree | grep -q ' 1438x18+'; do sleep 0.05; done; ";

// The mean X server time in ms from one key press to the next.
const letterGap = (keys: ReadonlyArray<XevEvent>) => {
  const first = keys[0]?.time ?? 0;
  const last = keys.at(-1)?.time ?? 0;
  return { count: keys.length, gap: (last - first) / (keys.length - 1) };
};

describe("Pixel actions", () => {
  afterEach(cleanupEnvs);

  // A Docker Sandbox with xev logging its pointer and key events, and its env.
  const createWatched = async () => {
    const env = makeEnv({ docker: true });
    const id = await makeSandbox(env, "docker");
    await startXev(env, id);
    return { env, id };
  };

  // As createWatched, then a fast click at 700,400 that gives the xev window
  // the keys.
  const createFocused = async () => {
    const sandbox = await createWatched();
    await runCli(sandbox.env, [
      "click",
      sandbox.id,
      "700",
      "400",
      "--pace",
      "fast",
    ]);
    return sandbox;
  };

  // The ButtonPress events xev saw.
  const readPresses = async (env: CliEnv, id: string) =>
    (await readXev(env, id)).filter((event) => event.type === "ButtonPress");

  // The KeyPress events xev saw after the first click.
  const readKeys = async (env: CliEnv, id: string) => {
    const events = await readXev(env, id);
    const clickAt = events.findIndex((event) => event.type === "ButtonPress");
    return events
      .slice(clickAt + 1)
      .filter((event) => event.type === "KeyPress");
  };

  // The keys pressed after the first click, by name.
  const readKeysyms = async (env: CliEnv, id: string) =>
    (await readKeys(env, id)).map((event) => event.keysym);

  it("screenshot --out writes a full-size PNG of the desktop", async () => {
    // Given
    const env = makeEnv({ docker: true });
    const id = await makeSandbox(env, "docker");
    const dir = mkdtempSync(join(tmpdir(), "proofbox-shot-"));
    trackTempDir(dir);
    const out = join(dir, "shot.png");
    // When
    const result = await runCli(env, ["screenshot", id, "--out", out]);
    // Then
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    const bytes = readFileSync(out);
    expect(bytes.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    expect(bytes.readUInt32BE(16)).toBe(1440);
    expect(bytes.readUInt32BE(20)).toBe(900);
  });

  it("a new Sandbox shows no xmessage window", async () => {
    // Given
    const env = makeEnv({ docker: true });
    const id = await makeSandbox(env, "docker");
    // When
    const result = await runCli(env, [
      "exec",
      id,
      "--",
      "sh",
      "-c",
      `${FLUXBOX_READY}tree=$(xwininfo -root -tree) && { printf '%s\\n' "$tree" | grep -c xmessage; true; }`,
    ]);
    // Then
    expect({ exitCode: result.exitCode, stdout: result.stdout }).toEqual({
      exitCode: 0,
      stdout: "0\n",
    });
  });

  it("a new Sandbox keeps a black desktop", async () => {
    // Given
    const env = makeEnv({ docker: true });
    const id = await makeSandbox(env, "docker");
    // When
    const result = await runCli(env, [
      "exec",
      id,
      "--",
      "sh",
      "-c",
      `${FLUXBOX_READY}/opt/proofbox/tools/ffmpeg -loglevel error -f x11grab -video_size 1x1 -i :99+700,600 -frames:v 1 -f rawvideo -pix_fmt rgb24 -y /tmp/pixel.rgb && od -An -tu1 /tmp/pixel.rgb | tr -s ' '`,
    ]);
    // Then
    expect({ exitCode: result.exitCode, stdout: result.stdout }).toEqual({
      exitCode: 0,
      stdout: " 0 0 0\n",
    });
  });

  it("fluxbox runs and writes its files next to the overlay", async () => {
    // Given
    const env = makeEnv({ docker: true });
    const id = await makeSandbox(env, "docker");
    // When
    const result = await runCli(env, [
      "exec",
      id,
      "--",
      "sh",
      "-c",
      `${FLUXBOX_READY}pgrep -x fluxbox >/dev/null && ls -A /home/app/.fluxbox`,
    ]);
    // Then
    expect({ exitCode: result.exitCode, stdout: result.stdout }).toEqual({
      exitCode: 0,
      stdout: "apps\ninit\nkeys\nmenu\noverlay\nwindowmenu\n",
    });
  });

  it("a frozen screen makes screenshot give up twice with exit 125", async () => {
    // Given: a normal screenshot first, then a frozen X server
    const env = makeEnv({ docker: true });
    const id = await makeSandbox(env, "docker");
    const dir = mkdtempSync(join(tmpdir(), "proofbox-shot-"));
    trackTempDir(dir);
    const warm = await runCli(env, [
      "screenshot",
      id,
      "--out",
      join(dir, "warm.png"),
    ]);
    expect(warm.stderr).toBe("");
    const container = containerOf(id);
    await docker([
      "exec",
      "-u",
      "root",
      container,
      "pkill",
      "-STOP",
      "-x",
      "Xvfb",
    ]);
    const out = join(dir, "frozen.png");
    try {
      // When
      const result = await runCli(env, ["screenshot", id, "--out", out], {
        set: { PROOFBOX_ANSWER_WAIT: "3s" },
      });
      // Then
      expect({
        exitCode: result.exitCode,
        stderr: result.stderr,
        written: existsSync(out),
      }).toEqual({
        exitCode: 125,
        stderr: `proofbox: the screenshot did not answer in 3s; trying once more\nSandbox ${id} did not answer the screenshot in 3s, twice. Try again in a minute. Keeper log: ${env.runtime}/docker-${id.slice("docker:".length)}.log\n`,
        written: false,
      });
    } finally {
      await docker([
        "exec",
        "-u",
        "root",
        container,
        "pkill",
        "-CONT",
        "-x",
        "Xvfb",
      ]);
    }
  });

  const press = { type: "ButtonPress", root: [700, 400], button: 1 };
  for (const { name, flags, expected } of [
    {
      name: "click presses the left button at the point",
      flags: [],
      expected: [press],
    },
    {
      name: "click --double presses the left button twice at the point",
      flags: ["--double"],
      expected: [press, press],
    },
  ]) {
    it(name, async () => {
      // Given
      const { env, id } = await createWatched();
      // When
      const result = await runCli(env, ["click", id, "700", "400", ...flags]);
      // Then
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("");
      expect(await readPresses(env, id)).toEqual(expected);
    });
  }

  it("hover moves the pointer and presses nothing", async () => {
    // Given
    const { env, id } = await createWatched();
    // When
    const result = await runCli(env, [
      "hover",
      id,
      "640",
      "360",
      "--pace",
      "fast",
    ]);
    // Then
    expect(result.exitCode).toBe(0);
    const events = await readXev(env, id);
    expect({
      presses: events.filter((event) => event.type === "ButtonPress"),
      last: events.filter((event) => event.type === "MotionNotify").at(-1),
    }).toEqual({
      presses: [],
      last: { type: "MotionNotify", root: [640, 360] },
    });
  });

  it("click glides at human pace by default", async () => {
    // Given
    const { env, id } = await createWatched();
    // When: timed, as the Docker suite checks real time on purpose
    // (CODING_STANDARDS.md:98)
    const start = performance.now();
    const result = await runCli(env, ["click", id, "100", "100"]);
    const elapsed = performance.now() - start;
    // Then
    expect(result.exitCode).toBe(0);
    expect(elapsed).toBeGreaterThanOrEqual(1100);
    const events = await readXev(env, id);
    const pressAt = events.findIndex((event) => event.type === "ButtonPress");
    const before = pressAt === -1 ? [] : events.slice(0, pressAt);
    expect(
      before.filter((event) => event.type === "MotionNotify").length,
    ).toBeGreaterThanOrEqual(10);
  });

  it("click --pace fast jumps to the point", async () => {
    // Given
    const { env, id } = await createWatched();
    // When
    const result = await runCli(env, [
      "click",
      id,
      "100",
      "100",
      "--pace",
      "fast",
    ]);
    // Then
    expect(result.exitCode).toBe(0);
    const events = await readXev(env, id);
    const pressAt = events.findIndex((event) => event.type === "ButtonPress");
    const before = pressAt === -1 ? [] : events.slice(0, pressAt);
    expect(
      before.filter((event) => event.type === "MotionNotify").length,
    ).toBeLessThanOrEqual(2);
  });

  it("click --pace fast --screenshot takes under 2 s", async () => {
    // Given: a warm Keeper
    const env = makeEnv({ docker: true });
    const id = await makeSandbox(env, "docker");
    const dir = mkdtempSync(join(tmpdir(), "proofbox-shot-"));
    trackTempDir(dir);
    await runCli(env, ["screenshot", id, "--out", join(dir, "warm.png")]);
    const out = join(dir, "shot.png");
    // When: timed, as the Docker suite checks real time on purpose
    // (CODING_STANDARDS.md:98)
    const start = performance.now();
    const result = await runCli(env, [
      "click",
      id,
      "700",
      "400",
      "--pace",
      "fast",
      "--screenshot",
      out,
    ]);
    const elapsed = performance.now() - start;
    // Then
    expect(result.exitCode).toBe(0);
    expect(elapsed).toBeLessThan(2000);
    const bytes = readFileSync(out);
    expect(bytes.readUInt32BE(16)).toBe(1440);
    expect(bytes.readUInt32BE(20)).toBe(900);
  });

  it("a click outside the screen is refused with the screen size", async () => {
    // Given
    const { env, id } = await createWatched();
    // When
    const result = await runCli(env, ["click", id, "1440", "100"]);
    // Then
    expect(result.exitCode).toBe(125);
    expect(result.stderr).toBe(
      "Point 1440,100 is outside the screen (1440x900); use x 0 to 1439 and y 0 to 899\n",
    );
    expect(await readPresses(env, id)).toHaveLength(0);
  });

  it("type sends each letter", async () => {
    // Given
    const { env, id } = await createFocused();
    // When
    const result = await runCli(env, ["type", id, "hello", "--pace", "fast"]);
    // Then
    expect(result.exitCode).toBe(0);
    const keys = await readKeysyms(env, id);
    expect(keys).toEqual(["h", "e", "l", "l", "o"]);
  });

  it("type at human pace waits 100 ms between letters", async () => {
    // Given
    const { env, id } = await createFocused();
    // When
    const result = await runCli(env, ["type", id, LETTERS_59]);
    // Then
    expect(result.exitCode).toBe(0);
    const { count, gap } = letterGap(await readKeys(env, id));
    expect(count).toBe(59);
    expect(gap).toBeGreaterThanOrEqual(90);
    expect(gap).toBeLessThanOrEqual(110);
  });

  it("type at --pace fast waits 12 ms between letters", async () => {
    // Given
    const { env, id } = await createFocused();
    // When
    const result = await runCli(env, [
      "type",
      id,
      LETTERS_59,
      "--pace",
      "fast",
    ]);
    // Then
    expect(result.exitCode).toBe(0);
    const { count, gap } = letterGap(await readKeys(env, id));
    expect(count).toBe(59);
    // Each letter adds its own send work on top of the 12 ms wait, so the
    // gap runs over 12, never under. CI measured 13.2 (#263); 15 still
    // fails on the 40 ms pace.
    expect(gap).toBeGreaterThanOrEqual(10.8);
    expect(gap).toBeLessThanOrEqual(15);
  });

  it("type with --letter 40ms waits 40 ms between letters", async () => {
    // Given
    const { env, id } = await createFocused();
    // When
    const result = await runCli(env, [
      "type",
      id,
      LETTERS_59,
      "--pace",
      "fast",
      "--letter",
      "40ms",
      "--type-max",
      "10s",
    ]);
    // Then
    expect(result.exitCode).toBe(0);
    const { count, gap } = letterGap(await readKeys(env, id));
    expect(count).toBe(59);
    expect(gap).toBeGreaterThanOrEqual(36);
    expect(gap).toBeLessThanOrEqual(44);
  });

  it("type sends text that starts with a dash as letters", async () => {
    // Given
    const { env, id } = await createFocused();
    // When
    const result = await runCli(env, ["type", id, "-n", "--pace", "fast"]);
    // Then
    expect(result.exitCode).toBe(0);
    const keys = await readKeysyms(env, id);
    expect(keys).toEqual(["minus", "n"]);
  });

  it("key sends a key combo", async () => {
    // Given
    const { env, id } = await createFocused();
    // When
    const result = await runCli(env, ["key", id, "ctrl+s", "--pace", "fast"]);
    // Then
    expect(result.exitCode).toBe(0);
    const keys = await readKeysyms(env, id);
    expect(keys).toEqual(["Control_L", "s"]);
  });

  it("scroll turns the wheel at the point", async () => {
    // Given
    const { env, id } = await createWatched();
    // When
    const result = await runCli(env, [
      "scroll",
      id,
      "700",
      "400",
      "down",
      "3",
      "--pace",
      "fast",
    ]);
    // Then
    expect(result.exitCode).toBe(0);
    expect(await readPresses(env, id)).toEqual([
      { type: "ButtonPress", root: [700, 400], button: 5 },
      { type: "ButtonPress", root: [700, 400], button: 5 },
      { type: "ButtonPress", root: [700, 400], button: 5 },
    ]);
  });

  it("a scroll with zero steps is refused", async () => {
    // Given
    const { env, id } = await createWatched();
    // When
    const result = await runCli(env, ["scroll", id, "700", "400", "down", "0"]);
    // Then
    expect(result.exitCode).toBe(125);
    expect(result.stderr).toBe("Bad steps 0: scroll needs at least 1\n");
    expect(await readPresses(env, id)).toHaveLength(0);
  });

  it("drag presses, moves, and releases", async () => {
    // Given
    const { env, id } = await createWatched();
    // When
    const result = await runCli(env, [
      "drag",
      id,
      "100",
      "200",
      "500",
      "200",
      "--pace",
      "fast",
    ]);
    // Then
    expect(result.exitCode).toBe(0);
    const events = await readXev(env, id);
    expect(
      events.filter(
        (event) =>
          event.type === "ButtonPress" || event.type === "ButtonRelease",
      ),
    ).toEqual([
      { type: "ButtonPress", root: [100, 200], button: 1 },
      { type: "ButtonRelease", root: [500, 200], button: 1 },
    ]);
  });

  it("a drag that ends outside the screen does nothing", async () => {
    // Given
    const { env, id } = await createWatched();
    // When
    const result = await runCli(env, ["drag", id, "100", "200", "1500", "200"]);
    // Then
    expect(result.exitCode).toBe(125);
    expect(result.stderr).toBe(
      "Point 1500,200 is outside the screen (1440x900); use x 0 to 1439 and y 0 to 899\n",
    );
    const events = await readXev(env, id);
    expect(
      events.filter(
        (event) =>
          event.type === "ButtonPress" || event.type === "MotionNotify",
      ),
    ).toHaveLength(0);
  });

  it("typing adds a typed line to the Action log when the last letter is in", async () => {
    // Given
    const env = makeEnv({ docker: true });
    const id = await makeSandbox(env, "docker");
    // When
    const result = await runCli(env, [
      "type",
      id,
      "abcdefghijklmnopqrst",
      "--pace",
      "fast",
      "--letter",
      "100ms",
    ]);
    // Then
    expect(result.exitCode).toBe(0);
    const cat = await runCli(env, [
      "exec",
      id,
      "--",
      "cat",
      "/run/proofbox/action-log.jsonl",
    ]);
    const [typeLine, typedLine] = cat.stdout
      .trim()
      .split("\n")
      .slice(-2)
      .map((line) =>
        Schema.decodeUnknownSync(Schema.parseJson(ActionLogLine))(line),
      );
    expect([typeLine?.kind, typedLine?.kind]).toEqual(["type", "typed"]);
    const span = (typedLine?.t ?? 0) - (typeLine?.t ?? 0);
    expect(span).toBeGreaterThanOrEqual(1.8);
    expect(span).toBeLessThanOrEqual(2.2);
  });

  it("each action adds a line to the Action log", async () => {
    // Given
    const env = makeEnv({ docker: true });
    const id = await makeSandbox(env, "docker");
    const dir = mkdtempSync(join(tmpdir(), "proofbox-shot-"));
    trackTempDir(dir);
    const startSec = await sandboxUptime(env, id);
    // When
    for (const argv of [
      ["screenshot", id, "--out", join(dir, "a.png")],
      ["click", id, "700", "400"],
      ["type", id, "ab"],
      ["key", id, "Return"],
      ["scroll", id, "700", "400", "down", "2"],
      ["drag", id, "100", "200", "500", "200"],
      ["hover", id, "640", "360"],
      ["click", id, "700", "400", "--double"],
    ]) {
      const args =
        argv[0] === "screenshot" ? argv : [...argv, "--pace", "fast"];
      const result = await runCli(env, args);
      expect(result.exitCode).toBe(0);
    }
    const endSec = await sandboxUptime(env, id);
    const cat = await runCli(env, [
      "exec",
      id,
      "--",
      "cat",
      "/run/proofbox/action-log.jsonl",
    ]);
    const lines = cat.stdout
      .trim()
      .split("\n")
      .map((line) =>
        Schema.decodeUnknownSync(Schema.parseJson(ActionLogLine))(line),
      );
    // Then
    expect(lines.map(({ t: _t, ...rest }) => rest)).toEqual([
      { kind: "screenshot", x: 720, y: 450 },
      { kind: "click", x: 700, y: 400 },
      { kind: "type", x: 700, y: 400 },
      { kind: "typed", x: 700, y: 400 },
      { kind: "key", x: 700, y: 400 },
      { kind: "scroll", x: 700, y: 400 },
      { kind: "drag", x: 100, y: 200, toX: 500, toY: 200 },
      { kind: "hover", x: 640, y: 360 },
      { kind: "click", x: 700, y: 400 },
    ]);
    let previous = startSec;
    for (const line of lines) {
      expect(line.t).toBeGreaterThanOrEqual(startSec - 0.01);
      expect(line.t).toBeLessThanOrEqual(endSec + 0.01);
      expect(line.t).toBeGreaterThanOrEqual(previous);
      previous = line.t;
    }
  });

  it("with FORCE_COLOR=1 each Pixel action prints its ✔ line", async () => {
    // Given
    const env = makeEnv({ docker: true });
    const id = await makeSandbox(env, "docker");
    const dir = mkdtempSync(join(tmpdir(), "proofbox-shot-"));
    trackTempDir(dir);
    const out = join(dir, "shot.png");
    const set = { FORCE_COLOR: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1" };
    // When
    const stderrs: string[] = [];
    for (const args of [
      ["click", id, "120", "340", "--pace", "fast"],
      ["type", id, "hello", "--pace", "fast"],
      ["key", id, "ctrl+a", "--pace", "fast"],
      ["scroll", id, "400", "300", "down", "3", "--pace", "fast"],
      ["drag", id, "10", "10", "200", "200", "--pace", "fast"],
      ["screenshot", id, "--out", out],
    ]) {
      stderrs.push((await runCli(env, args, { set })).stderr);
    }
    // Then
    expect(stderrs).toEqual([
      "✔ clicked 120,340\n",
      "✔ typed 5 letters\n",
      "✔ pressed ctrl+a\n",
      "✔ scrolled down 3 at 400,300\n",
      "✔ dragged 10,10 to 200,200\n",
      `✔ saved ${out}\n`,
    ]);
  });

  it("click --screenshot writes the screen after the click", async () => {
    // Given
    const { env, id } = await createWatched();
    const dir = mkdtempSync(join(tmpdir(), "proofbox-shot-"));
    trackTempDir(dir);
    const out = join(dir, "shot.png");
    // When
    const result = await runCli(env, [
      "click",
      id,
      "700",
      "400",
      "--screenshot",
      out,
    ]);
    // Then
    expect(result.exitCode).toBe(0);
    const bytes = readFileSync(out);
    expect(bytes.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    expect(bytes.readUInt32BE(16)).toBe(1440);
    expect(bytes.readUInt32BE(20)).toBe(900);
    const presses = await readPresses(env, id);
    expect(presses).toEqual([
      { type: "ButtonPress", root: [700, 400], button: 1 },
    ]);
  });

  it("click --mark --screenshot writes the screen after the click", async () => {
    // Given
    const { env, id } = await createWatched();
    await runCli(env, ["record", "start", id]);
    const dir = mkdtempSync(join(tmpdir(), "proofbox-shot-"));
    trackTempDir(dir);
    const out = join(dir, "shot.png");
    // When
    const result = await runCli(env, [
      "click",
      id,
      "700",
      "400",
      "--mark",
      "step 1: click",
      "--screenshot",
      out,
    ]);
    // Then
    expect(result.exitCode, result.stderr).toBe(0);
    const bytes = readFileSync(out);
    expect({
      head: [...bytes.subarray(0, 8)],
      width: bytes.readUInt32BE(16),
      height: bytes.readUInt32BE(20),
    }).toEqual({
      head: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      width: 1440,
      height: 900,
    });
  });

  it("the Pixel helper run through exec still clicks with its own arguments", async () => {
    // Given
    const { env, id } = await createWatched();
    // When
    const result = await runCli(env, [
      "exec",
      id,
      "--",
      "/opt/proofbox/pixel",
      "click",
      "700",
      "400",
      "1",
      "0",
      "0",
      "0",
    ]);
    // Then
    expect({
      code: result.exitCode,
      presses: (await readPresses(env, id)).length,
    }).toEqual({ code: 0, presses: 1 });
  });
});
