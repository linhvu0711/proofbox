import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import {
  type CliEnv,
  makeEnv,
  makeSandbox,
  type RunCliOptions,
  runCli,
  trackTempDir,
} from "./cli.ts";
import { containerOf } from "./docker.ts";

// Stops the Recording on id and downloads its Proof video to out. extra goes
// after --out.
export const recordStop = (
  env: CliEnv,
  id: string,
  out: string,
  extra: ReadonlyArray<string> = [],
  options: RunCliOptions = {},
) => runCli(env, ["record", "stop", id, "--out", out, ...extra], options);

// Runs the Sandbox's own ffmpeg on the video at path; ffmpeg names its streams
// on stderr.
export const probeVideo = (env: CliEnv, id: string, path: string) =>
  runCli(env, [
    "exec",
    id,
    "--",
    "/opt/proofbox/tools/ffmpeg",
    "-hide_banner",
    "-i",
    path,
  ]);

// A fast right click at the centre of the 1440x900 Linux screen, which opens
// the desktop menu. extra goes after --pace fast.
export const rightClickCentre = (
  env: CliEnv,
  id: string,
  extra: ReadonlyArray<string> = [],
) =>
  runCli(env, [
    "click",
    id,
    "720",
    "450",
    "--button",
    "right",
    "--pace",
    "fast",
    ...extra,
  ]);

export const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

// The desktop menu shows as one more override-redirect window at the top
// level; fluxbox keeps two there, its toolbar and a 10x10 window off
// screen (P1). X has no event a shell can block on for it, so the
// Sandbox checks every 50 ms and the exec's exit is the signal.
const MENU_WINDOWS =
  "n=0; for w in $(xdotool search --onlyvisible --maxdepth 1 --name ''); do xwininfo -id \"$w\" | grep -q 'Override Redirect State: yes' && n=$((n+1)); done; echo \"$n\"";

export const untilMenu = async (
  env: CliEnv,
  id: string,
  state: "open" | "closed",
) => {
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

// Starts a Recording on id as a test's setup, and gives a temp folder for
// its Proof video. Throws when the start fails.
export const recordOn = async (env: CliEnv, id: string) => {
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

// Sandbox makers for one test file's describe: create makes a Docker Sandbox
// and adds its container to containers, which the file's afterEach removes.
export const dockerSandboxes = (containers: string[]) => {
  const create = async (env: CliEnv) => {
    const id = await makeSandbox(env, "docker");
    containers.push(containerOf(id));
    return id;
  };

  // A Docker Sandbox with a Recording running, its env, and a temp folder for
  // its Proof video.
  const recordingSandbox = async () => {
    const env = makeEnv({ docker: true });
    const id = await create(env);
    const dir = await recordOn(env, id);
    return { env, id, dir };
  };

  return { create, recordingSandbox };
};
