import { type ChildProcess, execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FileSystem } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { Effect, Option } from "effect";
import { inject } from "vitest";
import { lockOwnerFile } from "../../src/file-lock.ts";
import {
  lockOwnerText,
  parsePidFile,
  stillRuns,
} from "../../src/process-owner.ts";
import { containerOf, removeContainers } from "./docker.ts";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

export interface CliEnv {
  readonly root: string;
  readonly runtime: string;
  readonly env: {
    readonly PROOFBOX_FAKE_ROOT: string;
    readonly PROOFBOX_RUNTIME_DIR: string;
    readonly PROOFBOX_FAKE_TOKEN: string;
    readonly DOCKER_HOST?: string;
    readonly PROOFBOX_NAMESPACE_COMPUTE_URL?: string;
    readonly PROOFBOX_NAMESPACE_IAM_URL?: string;
    readonly PROOFBOX_NAMESPACE_TOKEN_URL?: string;
    readonly PROOFBOX_OPEN?: string;
    readonly HOME?: string;
  };
}

const made: string[] = [];
// The runtime folders of made envs, whose Keepers cleanup kills.
const runtimes: string[] = [];
// The test containers of made Docker Sandboxes, which cleanup removes.
const containers: string[] = [];

export const makeEnv = (
  options: { readonly docker?: boolean; readonly namespace?: boolean } = {},
): CliEnv => {
  const root = mkdtempSync(join(tmpdir(), "proofbox-fake-"));
  const home =
    options.namespace === true || options.docker === true
      ? undefined
      : mkdtempSync(join(tmpdir(), "proofbox-home-"));
  // ssh control sockets live in the runtime dir, and macOS caps a socket
  // path at 103 characters; its per-user tmpdir is too long for that.
  const runtime = mkdtempSync(
    join(
      process.platform === "darwin" ? "/tmp" : tmpdir(),
      "proofbox-runtime-",
    ),
  );
  made.push(root, runtime, ...(home === undefined ? [] : [home]));
  runtimes.push(runtime);
  return {
    root,
    runtime,
    env: {
      PROOFBOX_FAKE_ROOT: root,
      PROOFBOX_RUNTIME_DIR: runtime,
      // The fake Provider needs a login; plain tests log in with the
      // env token unless they unset it.
      PROOFBOX_FAKE_TOKEN: "t0k",
      // Plain tests must not touch the host Docker daemon.
      ...(options.docker === true
        ? {}
        : { DOCKER_HOST: "unix:///nonexistent/proofbox-test.sock" }),
      // Plain tests must not touch the real Compute API: port 9
      // never answers.
      ...(options.namespace === true
        ? {}
        : {
            PROOFBOX_NAMESPACE_COMPUTE_URL: "http://127.0.0.1:9/{region}",
            PROOFBOX_NAMESPACE_IAM_URL: "http://127.0.0.1:9",
            PROOFBOX_NAMESPACE_TOKEN_URL: "http://127.0.0.1:9",
            PROOFBOX_OPEN: "/nonexistent/proofbox-test-open",
          }),
      // Plain tests must not read the developer's own logins file.
      ...(home === undefined ? {} : { HOME: home }),
    },
  };
};

// Deletes a test's temp folder. A write already under way when the test
// ended, as a Deadline push or a killed Keeper's last log line, can land a
// file in it; the retries let that write finish.
const removeTempDir = (dir: string): void => {
  rmSync(dir, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  });
};

// Kills each Keeper whose pid file lies in `runtime`, so none starts a
// write there while the folder goes; a Keeper ended with SIGTERM would log
// its stop as the folder goes. The start time in the pid file keeps a
// reused pid safe.
const killKeepers = Effect.fn("cli.killKeepers")(function* (runtime: string) {
  const fs = yield* FileSystem.FileSystem;
  const names = yield* fs
    .readDirectory(runtime)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  for (const name of names.filter((entry) => entry.endsWith(".pid"))) {
    const text = yield* fs
      .readFileString(join(runtime, name))
      .pipe(Effect.orElseSucceed(() => ""));
    for (const { pid, started } of Option.toArray(parsePidFile(text))) {
      if (yield* stillRuns(pid, started)) {
        yield* Effect.try(() => process.kill(pid, "SIGKILL")).pipe(
          Effect.ignore,
        );
      }
    }
  }
});

export const cleanupEnvs = async (): Promise<void> => {
  await removeContainers(containers);
  await Effect.runPromise(
    Effect.forEach(runtimes.splice(0), killKeepers, { discard: true }).pipe(
      Effect.provide(NodeContext.layer),
    ),
  );
  for (const dir of made.splice(0)) {
    removeTempDir(dir);
  }
};

// The Keeper loads a preload that leaves a looping link at its socket, so
// it fails the same way on every system. A file URL keeps a repo path with
// a space whole inside NODE_OPTIONS.
export const keeperCannotStart: Readonly<Record<string, string>> = {
  NODE_OPTIONS: `--import=${new URL("./no-keeper.ts", import.meta.url).href}`,
};

// A lock folder whose owner is a process that no longer runs, as a
// proofbox killed while it held the lock leaves.
export const lockOfDeadProcess = (dir: string): void => {
  const dead = spawnSync("true").pid;
  mkdirSync(dir);
  writeFileSync(
    lockOwnerFile(dir),
    lockOwnerText({ pid: dead, token: "dead", started: "" }),
  );
};

export const trackTempDir = (dir: string): void => {
  made.push(dir);
};

export const trackContainer = (name: string): void => {
  containers.push(name);
};

// An Effect test's temp folder, deleted when the test's scope closes. Not
// `FileSystem.makeTempDirectoryScoped`: that deletes once, and a late write
// (see removeTempDir) fails it. It needs only a Scope, so a test can make
// it before its layers are provided. `directory` is the parent, the system
// temp folder unless given.
export const scopedTempDir = Effect.fn("cli.scopedTempDir")(function* (
  prefix: string,
  directory?: string,
) {
  return yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(directory ?? tmpdir(), prefix))),
    (dir) => Effect.sync(() => removeTempDir(dir)),
  );
});

// A setup script holding `content`, in its own tracked folder.
export const setupScript = (content: string): string => {
  const dir = mkdtempSync(join(tmpdir(), "proofbox-setup-"));
  trackTempDir(dir);
  const path = join(dir, "setup.sh");
  writeFileSync(path, content);
  return path;
};

// An empty tracked folder for a test's Snapshots.
export const snapshotsDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "proofbox-snapshots-"));
  trackTempDir(dir);
  return dir;
};

// Runs git in `dir` as the test author with signing off, so the user's git
// config cannot change a commit. Throws when git fails.
export const runGit = (
  dir: string,
  args: ReadonlyArray<string>,
  env?: NodeJS.ProcessEnv,
) => {
  const result = spawnSync(
    "git",
    [
      "-c",
      "user.name=proofbox",
      "-c",
      "user.email=test@proofbox.invalid",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd: dir, env, encoding: "utf8" },
  );
  if (result.status !== 0) {
    throw (
      result.error ??
      new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`)
    );
  }
  return result;
};

export const makeGitFolder = (options: {
  readonly committed: Record<string, string>;
  readonly untracked?: Record<string, string>;
}): string => {
  const dir = mkdtempSync(join(tmpdir(), "proofbox-work-"));
  made.push(dir);
  const write = (files: Record<string, string>) => {
    for (const [path, contents] of Object.entries(files)) {
      const full = join(dir, path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, contents);
    }
  };
  write(options.committed);
  runGit(dir, ["init", "-q"]);
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-qm", "init"]);
  write(options.untracked ?? {});
  return dir;
};

// The Work folder the upload tests send: 4 files once dist/ is ignored.
export const uploadFolder = (): string =>
  makeGitFolder({
    committed: {
      "a.txt": "a\n",
      "src/b.txt": "b\n",
      ".gitignore": "dist/\n",
    },
    untracked: { "new.txt": "n\n", "dist/out.js": "x\n" },
  });

export interface CliResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface RunCliOptions {
  readonly source?: boolean;
  readonly maxBuffer?: number;
  readonly timeout?: number;
  readonly set?: Readonly<Record<string, string>>;
  readonly unset?: ReadonlyArray<string>;
  readonly input?: string;
  // Sees stderr as it comes, while the command still runs; `interrupt`
  // sends it SIGINT, as Ctrl-C does.
  readonly onStderr?: (chunk: string, interrupt: () => void) => void;
  // Gets `interrupt` as soon as the command starts, for a test that
  // sends Ctrl-C on a signal of its own rather than on output.
  readonly onSpawn?: (interrupt: () => void) => void;
}

// Runs a Node entry file from the repo root and gives its child, for a
// caller that writes to it or signals it, and its result. A signal, or a
// timeout when one is given, that ends it gives exit code 1.
export const runNodeEntry = (
  entry: string,
  args: ReadonlyArray<string>,
  options: {
    readonly env: Record<string, string | undefined>;
    readonly timeout?: number;
    readonly maxBuffer?: number;
  },
): { readonly child: ChildProcess; readonly result: Promise<CliResult> } => {
  let resolve!: (result: CliResult) => void;
  const result = new Promise<CliResult>((done) => {
    resolve = done;
  });
  const child = execFile(
    process.execPath,
    // `--` ends Node's own flag scan; without it Node treats a
    // `--env-file` meant for the CLI as its own (nodejs/node#54232).
    ["--", entry, ...args],
    {
      cwd: repoRoot,
      env: options.env,
      timeout: options.timeout,
      maxBuffer: options.maxBuffer ?? 1024 * 1024,
    },
    (error, stdout, stderr) => {
      resolve({
        stdout,
        stderr,
        exitCode:
          error === null ? 0 : typeof error.code === "number" ? error.code : 1,
      });
    },
  );
  return { child, result };
};

export const cliEntry = (): string => inject("cliEntry");

export const runCli = (
  env: CliEnv,
  args: ReadonlyArray<string>,
  options: RunCliOptions = {},
): Promise<CliResult> => {
  const childEnv: Record<string, string | undefined> = {
    ...process.env,
    ...env.env,
    ...options.set,
  };
  for (const key of ["FORCE_COLOR", "NO_COLOR"]) {
    if (options.set?.[key] === undefined) delete childEnv[key];
  }
  for (const key of options.unset ?? []) {
    delete childEnv[key];
  }
  const { child, result } = runNodeEntry(
    options.source === true ? "src/main.ts" : cliEntry(),
    args,
    {
      env: childEnv,
      // The Namespace Provider's create builds the Base image on a fresh
      // host, which can run for minutes, and on failure may still need a
      // few seconds to delete the host before the process exits.
      timeout: options.timeout ?? 480_000,
      maxBuffer: options.maxBuffer ?? 1024 * 1024,
    },
  );
  if (options.input !== undefined) {
    child.stdin?.end(options.input);
  }
  options.onSpawn?.(() => child.kill("SIGINT"));
  const onStderr = options.onStderr;
  if (onStderr !== undefined) {
    child.stderr?.on("data", (chunk: Buffer | string) =>
      onStderr(String(chunk), () => child.kill("SIGINT")),
    );
  }
  return result;
};

// Makes a Sandbox as a test's setup and returns its id. A test of create
// itself calls runCli and reads the whole result. A docker Sandbox's
// container is removed by cleanupEnvs.
export const makeSandbox = async (
  env: CliEnv,
  provider: "fake" | "docker",
  extra: ReadonlyArray<string> = [],
  options: RunCliOptions = {},
): Promise<string> => {
  const created = await runCli(
    env,
    ["create", "--os", "linux", "--provider", provider, ...extra],
    options,
  );
  if (created.exitCode !== 0) {
    throw new Error(`create exited ${created.exitCode}: ${created.stderr}`);
  }
  const id = created.stdout.trim();
  if (provider === "docker") {
    trackContainer(containerOf(id));
  }
  return id;
};

// Reads the screen size and the browser version inside the Sandbox `id`.
export const desktopInfo = async (env: CliEnv, id: string) => {
  const dimensions = await runCli(env, [
    "exec",
    id,
    "--",
    "sh",
    "-c",
    "xdpyinfo | grep dimensions",
  ]);
  const chromium = await runCli(env, [
    "exec",
    id,
    "--",
    "chromium",
    "--version",
  ]);
  return { dimensions, chromium };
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
