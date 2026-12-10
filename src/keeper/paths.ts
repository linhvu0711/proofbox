import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command, FileSystem } from "@effect/platform";
import { Config, Effect, Option, Schema } from "effect";
import { captureCommand } from "../command-events.ts";
import {
  causeText,
  isSystemError,
  ProviderError,
  platformReason,
} from "../errors.ts";
import { fileStem } from "../sandbox-id.ts";

export interface KeeperPaths {
  readonly dir: string;
  readonly socket: string;
  readonly pid: string;
  // Held by a Keeper from its socket check until it listens.
  readonly startLock: string;
  readonly log: string;
  readonly key: string;
  // The host keys the Namespace SSH gateway pinned for the host.
  readonly knownHosts: string;
  readonly sshdKnownHosts: string;
  readonly control: string;
  readonly maxLife: string;
  // The Sandbox's own Deadline as the detached host-expiry reads it: the
  // host dies at this instant even when use of it kept its own Deadline
  // further out.
  readonly deadline: string;
  // The OS of a host made by a Provider with more than one OS.
  readonly os: string;
  // Written by `create` once the Sandbox is made; an early Keeper waits
  // for it.
  readonly made: string;
}

// The folder that holds every Keeper's files on this machine.
export const runtimeDir = Effect.fn("paths.runtimeDir")(function* (
  provider: string,
) {
  const dir = yield* Config.string("PROOFBOX_RUNTIME_DIR").pipe(
    Config.withDefault(join(tmpdir(), `proofbox-${process.getuid?.() ?? 0}`)),
    Effect.mapError(
      (cause) =>
        new ProviderError({
          provider,
          reason: causeText(cause),
        }),
    ),
  );
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 }).pipe(
    // mkdir's mode only applies to a new dir; the socket must stay
    // unreachable by other local users even for a preexisting dir.
    Effect.zipRight(fs.chmod(dir, 0o700)),
    Effect.mapError(
      (error) =>
        new ProviderError({
          provider,
          reason: platformReason(error),
        }),
    ),
  );
  return dir;
});

export const keeperPaths = Effect.fn("paths.keeperPaths")(function* (id: {
  readonly provider: string;
  readonly name: string;
}) {
  const dir = yield* runtimeDir(id.provider);
  const stem = `${id.provider}-${id.name}`;
  return {
    dir,
    socket: join(dir, `${stem}.sock`),
    pid: join(dir, `${stem}.pid`),
    startLock: join(dir, `${stem}.start-lock`),
    log: join(dir, `${stem}.log`),
    key: join(dir, `${stem}.key`),
    knownHosts: join(dir, `${stem}.known-hosts`),
    sshdKnownHosts: join(dir, `${stem}.sshd-known-hosts`),
    control: join(dir, `${stem}.ctl`),
    maxLife: join(dir, `${stem}.max-life`),
    deadline: join(dir, `${stem}.deadline`),
    os: join(dir, `${stem}.os`),
    made: join(dir, `${stem}.made`),
  };
});

// The Keeper files of one Sandbox id.
export const keeperPathsOf = Effect.fn("paths.keeperPathsOf")(
  (id: {
    readonly prefix: string;
    readonly region: string | undefined;
    readonly name: string;
  }) => keeperPaths({ provider: id.prefix, name: fileStem(id) }),
);

// When a process started: on Linux its start tick in /proc, which every
// Linux has, else the text of /bin/ps, which macOS always has. Gone means
// the process is not there; Unknown means neither could say.
type ProcessStart =
  | { readonly _tag: "Started"; readonly at: string }
  | { readonly _tag: "Gone" }
  | { readonly _tag: "Unknown" };

const startOf = Effect.fn("paths.startOf")(function* (pid: number) {
  if (process.platform === "linux") {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.readFileString(join("/proc", String(pid), "stat")).pipe(
      Effect.map((stat): ProcessStart => {
        // Field 22, counted past the parenthesized name, which may
        // hold spaces.
        const at = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
        return at === undefined ? { _tag: "Unknown" } : { _tag: "Started", at };
      }),
      Effect.catchAll((error) =>
        Effect.succeed<ProcessStart>(
          isSystemError(error, "NotFound")
            ? { _tag: "Gone" }
            : { _tag: "Unknown" },
        ),
      ),
    );
  }
  return yield* captureCommand(
    // The C locale keeps the text the same in every process.
    Command.make("/bin/ps", "-o", "lstart=", "-p", String(pid)).pipe(
      Command.env({ LC_ALL: "C" }, { extendEnv: false }),
    ),
  ).pipe(
    Effect.map(({ exitCode, stdout }): ProcessStart => {
      const at = stdout.trim();
      return at !== ""
        ? { _tag: "Started", at }
        : exitCode !== 0
          ? { _tag: "Gone" }
          : { _tag: "Unknown" };
    }),
    Effect.orElseSucceed((): ProcessStart => ({ _tag: "Unknown" })),
  );
});

// Whether this user runs a process with this id. A create mark sits in
// this user's runtime dir, so its create ran as this user: EPERM is some
// other user's process, which cannot be that create.
const runsAsMe = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const PidText = Schema.String.pipe(Schema.pattern(/^\d+$/));

// A pid file, such as the Keeper's or a create mark: the pid and the
// process's start time as `ownStart` gives it, a line each.
export const pidFileText = (pid: number, started: string): string =>
  `${pid}\n${started}\n`;

// The pid and start time a pid file holds; none when its first line is no
// pid. A file with no start line, as an older proofbox wrote, reads as an
// empty start time.
export const parsePidFile = (
  text: string,
): Option.Option<{ readonly pid: number; readonly started: string }> => {
  const [pid = "", started = ""] = text.split("\n");
  return Schema.is(PidText)(pid)
    ? Option.some({ pid: Number(pid), started })
    : Option.none();
};

// This process's start time, as `stillRuns` compares it; empty when it
// cannot be told.
export const ownStart = Effect.map(startOf(process.pid), (own) =>
  own._tag === "Started" ? own.at : "",
);

// Whether process `pid` still runs and is the one that started at
// `started`, so an id reused by some other process does not pass for it.
// With no start time to compare, a process id this user runs counts.
export const stillRuns = Effect.fn("paths.stillRuns")(function* (
  pid: number,
  started: string,
) {
  const now = yield* startOf(pid);
  return now._tag === "Started"
    ? started === ""
      ? runsAsMe(pid)
      : started === now.at
    : now._tag === "Unknown" && runsAsMe(pid);
});
