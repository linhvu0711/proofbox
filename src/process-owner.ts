import { join } from "node:path";
import { Command, FileSystem } from "@effect/platform";
import { Effect, Option, Schema } from "effect";
import { captureCommand } from "./command-events.ts";
import { isSystemError } from "./errors.ts";

// Who owns a file proofbox keeps while a process runs: a lock's owner
// record and a pid file, and whether that process still runs. The two
// formats differ, and stay as older proofbox builds wrote them: a lock
// owner holds a token line between the pid and the start time, a pid file
// does not, so one parser for both would read a token as a start time.

// When a process started: on Linux its start tick in /proc, which every
// Linux has, else the text of /bin/ps, which macOS always has. Gone means
// the process is not there; Unknown means neither could say.
type ProcessStart =
  | { readonly _tag: "Started"; readonly at: string }
  | { readonly _tag: "Gone" }
  | { readonly _tag: "Unknown" };

const startOf = Effect.fn("processOwner.startOf")(function* (pid: number) {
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

const Pid = Schema.Number.pipe(Schema.int(), Schema.positive());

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
// With no start time to compare, a process id this user runs counts. An
// id that is no process id, as a broken owner file gives, never runs.
export const stillRuns = Effect.fn("processOwner.stillRuns")(function* (
  pid: number,
  started: string,
) {
  if (!Schema.is(Pid)(pid)) {
    return false;
  }
  const now = yield* startOf(pid);
  return now._tag === "Started"
    ? started === ""
      ? runsAsMe(pid)
      : started === now.at
    : now._tag === "Unknown" && runsAsMe(pid);
});

// The owner a lock names: its process, the token of the run that holds
// it, and the process's start time as `ownStart` gives it.
export interface LockOwner {
  readonly pid: number;
  readonly token: string;
  readonly started: string;
}

export const lockOwnerText = (owner: LockOwner): string =>
  `${owner.pid}\n${owner.token}\n${owner.started}\n`;

// A lock owner as its text gives it. A pid that is no number stays as it
// reads, so `stillRuns` judges that owner gone.
export const parseLockOwner = (text: string): LockOwner => {
  const [pid = "", token = "", started = ""] = text.split("\n");
  return { pid: Number(pid), token, started };
};
