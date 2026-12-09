import { execFile } from "node:child_process";
import { type CliEnv, runCli } from "./cli.ts";

// Runs the docker CLI. Resolves with its stdout; a failed command rejects
// with what it printed.
export const docker = (args: ReadonlyArray<string>): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile("docker", args, (error, stdout, stderr) => {
      if (error === null) {
        resolve(stdout);
      } else {
        reject(new Error(stderr.trim() || stdout.trim() || error.message));
      }
    });
  });

// The container behind a docker Sandbox id.
export const containerOf = (id: string) =>
  `proofbox-${id.slice("docker:".length)}`;

// `-f` already exits 0 for a name that is gone; the match keeps a Docker
// that exits 1 for it from failing the cleanup. Any other failure is real
// and fails the test.
const unlessGone = (gone: RegExp) => (error: unknown) => {
  if (error instanceof Error && gone.test(error.message)) {
    return;
  }
  throw error;
};

// Removes each container, and empties the list.
export const removeContainers = async (names: string[]) => {
  for (const name of names.splice(0)) {
    await docker(["rm", "-f", name]).catch(unlessGone(/no such container/i));
  }
};

export const removeImage = async (tag: string) => {
  await docker(["image", "rm", "-f", tag]).catch(unlessGone(/no such image/i));
};

// Seconds since the Sandbox booted, read inside it.
export const sandboxUptime = async (env: CliEnv, id: string) =>
  Number(
    (
      await runCli(env, [
        "exec",
        id,
        "--",
        "cut",
        "-d",
        " ",
        "-f1",
        "/proc/uptime",
      ])
    ).stdout,
  );
