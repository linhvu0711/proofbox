import { join } from "node:path";
import { Command, CommandExecutor, FileSystem } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Chunk, Duration, Effect, Layer, Stream } from "effect";
import { describe, expect } from "vitest";
import { runCommand } from "../src/command-checks.ts";
import { makeFakeProvider } from "../src/fake/fake-provider.ts";
import { Progress } from "../src/progress.ts";
import { scopedTempDir } from "./support/cli.ts";
import { noProgress } from "./support/layers.ts";
import { nodeFs } from "./support/node-fs.ts";
import { fakeSandbox } from "./support/providers.ts";

// A root the fake has not made yet, in a temp folder gone with the test.
const makeRoot = Effect.map(scopedTempDir("proofbox-fake-"), (parent) =>
  join(parent, "root"),
);

// The fake Sandbox's clock stopped at `seconds`: each command the fake
// runs finds a `date` first on its PATH that prints them.
const stoppedSandboxClock = (seconds: number) =>
  Layer.scoped(
    CommandExecutor.CommandExecutor,
    Effect.gen(function* () {
      const bin = yield* scopedTempDir("proofbox-date-");
      yield* (yield* FileSystem.FileSystem).writeFileString(
        join(bin, "date"),
        `#!/bin/sh\necho ${seconds}\n`,
        { mode: 0o755 },
      );
      const real = yield* CommandExecutor.CommandExecutor;
      return CommandExecutor.makeExecutor((command) =>
        real.start(
          Command.env(command, { PATH: `${bin}:${process.env.PATH ?? ""}` }),
        ),
      );
    }),
  );

describe("fake Provider", () => {
  it.scoped("create refuses an idle time that is not whole seconds", () =>
    Effect.gen(function* () {
      // Given
      const root = yield* makeRoot;
      const fake = makeFakeProvider({ fs: nodeFs, root, watch: "none" });
      // When
      const error = yield* fake
        .create({
          os: "linux",
          idle: Duration.millis(1500),
          maxLife: Duration.hours(1),
        })
        .pipe(Effect.provideService(Progress, noProgress), Effect.flip);
      // Then: a ProviderError, and no Sandbox folder was made
      expect(error._tag).toBe("ProviderError");
      if (error._tag === "ProviderError") {
        expect(error.reason).toContain("whole number of seconds");
      }
      const fs = yield* FileSystem.FileSystem;
      expect(
        (yield* fs.exists(root)) ? yield* fs.readDirectory(root) : [],
      ).toEqual([]);
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("list of a root that does not exist gives no Sandboxes", () =>
    Effect.gen(function* () {
      // Given: a root no create has made yet
      const root = yield* makeRoot;
      const fake = makeFakeProvider({ fs: nodeFs, root, watch: "none" });
      // When
      const result = yield* fake.list;
      // Then
      expect(result).toEqual({ infos: [], unreached: [], unfinished: [] });
    }),
  );

  it.scoped("get reads a whole Sandbox while an extend rewrites it", () =>
    Effect.gen(function* () {
      // Given: a fake Sandbox
      const root = yield* makeRoot;
      const { fake, info: sandbox } = yield* fakeSandbox(
        root,
        Duration.minutes(15),
        Duration.hours(3),
      );
      // When: many extends and gets run at the same time
      const deadline = new Date(Duration.toMillis(Duration.minutes(20)));
      yield* Effect.all(
        [
          Effect.forEach(
            Array.from({ length: 200 }),
            () =>
              fake.extend({ name: sandbox.name, region: undefined }, deadline),
            { discard: true },
          ),
          Effect.forEach(
            Array.from({ length: 200 }),
            () => fake.get({ name: sandbox.name, region: undefined }),
            { discard: true },
          ),
        ],
        { concurrency: "unbounded" },
      );
      // Then: no get failed, and no temp file is left behind
      const fs = yield* FileSystem.FileSystem;
      expect(
        yield* fs.readDirectory(join(root, sandbox.name)),
      ).not.toContainEqual(expect.stringMatching(/\.tmp$/));
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("extend writes the Deadline that get reads, in whole seconds", () =>
    Effect.gen(function* () {
      // Given: a fake Sandbox
      const root = yield* makeRoot;
      const { fake, info: sandbox } = yield* fakeSandbox(
        root,
        Duration.minutes(15),
        Duration.hours(3),
      );
      const ref = { name: sandbox.name, region: undefined };
      // When
      yield* fake.extend(ref, new Date(1_200_500));
      const info = yield* fake.get(ref);
      const file = yield* (yield* FileSystem.FileSystem).readFileString(
        join(root, sandbox.name, "deadline"),
      );
      // Then
      expect({ deadline: info.deadline.toISOString(), file }).toEqual({
        deadline: "1970-01-01T00:20:00.000Z",
        file: "1200\n",
      });
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("fake exec feeds stdin to the command", () =>
    Effect.gen(function* () {
      // Given: a fake Sandbox
      const root = yield* makeRoot;
      const { fake, info: sandbox } = yield* fakeSandbox(
        root,
        Duration.minutes(15),
        Duration.hours(3),
      );
      // When: `cat` runs with a stdin stream
      const collected = yield* fake
        .connect({ name: sandbox.name, region: undefined })
        .pipe(
          Effect.flatMap((connection) =>
            Stream.runCollect(
              runCommand(connection, ["cat"], {
                stdin: Stream.make(new TextEncoder().encode("hi\n")),
              }),
            ),
          ),
          Effect.scoped,
        );
      // Then: the bytes come back on stdout and the exit is clean
      const events = Chunk.toReadonlyArray(collected);
      const decoder = new TextDecoder();
      const stdout = events
        .filter((event) => event._tag === "Stdout")
        .map((event) => decoder.decode(event.bytes))
        .join("");
      expect(stdout).toBe("hi\n");
      expect(events.some((event) => event._tag === "Stderr")).toBe(false);
      expect(events[events.length - 1]).toEqual({
        _tag: "Exit",
        code: 0,
        kills: { before: 0, after: 0 },
      });
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("a command on the fake pushes the Deadline that get reads", () =>
    Effect.gen(function* () {
      // Given: a fake Sandbox idle 15 min, made at TestClock second 0, so
      // its Deadline is second 900, and the Sandbox's clock stopped at
      // second 5000
      const root = yield* makeRoot;
      const { fake, info: sandbox } = yield* fakeSandbox(
        root,
        Duration.minutes(15),
        Duration.hours(3),
      );
      const ref = { name: sandbox.name, region: undefined };
      // When: a command prints the Sandbox's clock
      const events = yield* fake.connect(ref).pipe(
        Effect.flatMap((connection) =>
          Stream.runCollect(runCommand(connection, ["date", "+%s"])),
        ),
        Effect.scoped,
        Effect.provide(stoppedSandboxClock(5000)),
      );
      const info = yield* fake.get(ref);
      // Then: the push after the command set the Deadline 15 min from the
      // second the command printed
      const printed = Number(
        Chunk.toReadonlyArray(events)
          .filter((event) => event._tag === "Stdout")
          .map((event) => new TextDecoder().decode(event.bytes))
          .join(""),
      );
      expect({ printed, deadline: info.deadline.getTime() / 1000 }).toEqual({
        printed: 5000,
        deadline: 5900,
      });
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scopedLive(
    "fake exec gives a command with no stdin end of input at once",
    () =>
      Effect.gen(function* () {
        // Given: a fake Sandbox
        const root = yield* makeRoot;
        const { fake, info: sandbox } = yield* fakeSandbox(
          root,
          Duration.minutes(15),
          Duration.hours(3),
        );
        // When: a command that reads stdin runs with no stdin given
        const collected = yield* fake
          .connect({ name: sandbox.name, region: undefined })
          .pipe(
            Effect.flatMap((connection) =>
              Stream.runCollect(
                runCommand(connection, ["sh", "-c", 'read x; echo "rc:$?"']),
              ),
            ),
            Effect.scoped,
          );
        // Then: `read` sees end of input at once and the exit is clean
        const events = Chunk.toReadonlyArray(collected);
        const decoder = new TextDecoder();
        const stdout = events
          .filter((event) => event._tag === "Stdout")
          .map((event) => decoder.decode(event.bytes))
          .join("");
        expect({ stdout, last: events[events.length - 1] }).toEqual({
          stdout: "rc:1\n",
          last: { _tag: "Exit", code: 0, kills: { before: 0, after: 0 } },
        });
      }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped(
    "fake exec fails with a ProviderError when the command cannot start",
    () =>
      Effect.gen(function* () {
        // Given: a fake Sandbox whose home folder is gone
        const root = yield* makeRoot;
        const { fake, info: sandbox } = yield* fakeSandbox(
          root,
          Duration.minutes(15),
          Duration.hours(3),
        );
        yield* (yield* FileSystem.FileSystem).remove(
          join(root, sandbox.name, "home"),
          { recursive: true },
        );
        // When
        const error = yield* fake
          .connect({ name: sandbox.name, region: undefined })
          .pipe(
            Effect.flatMap((connection) =>
              Stream.runDrain(runCommand(connection, ["true"])),
            ),
            Effect.scoped,
            Effect.flip,
          );
        // Then: a ProviderError from the fake, naming the missing folder
        expect(error._tag).toBe("ProviderError");
        if (error._tag === "ProviderError") {
          expect(error.provider).toBe("fake");
          expect(error.reason).toContain("NotFound");
        }
      }).pipe(Effect.provide(NodeContext.layer)),
  );
});
