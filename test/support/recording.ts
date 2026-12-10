import { type CliEnv, type RunCliOptions, runCli } from "./cli.ts";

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
