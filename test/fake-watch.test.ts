import { join } from "node:path";
import { FileSystem } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { it } from "@effect/vitest";
import {
  Clock,
  Duration,
  Effect,
  Exit,
  Fiber,
  Option,
  Queue,
  Schema,
  TestClock,
} from "effect";
import { afterEach, describe, expect } from "vitest";
import { SandboxFile } from "../src/fake/fake-provider.ts";
import { watchSandbox } from "../src/fake/watch.ts";
import {
  cleanupEnvs,
  makeEnv,
  makeSandbox,
  runCli,
  scopedTempDir,
} from "./support/cli.ts";
import { folderHolds } from "./support/wait.ts";

// A whole Sandbox made at t=0: its `sandbox.json` and its Deadline file,
// the Deadline `deadlineSeconds` after t=0.
const writeWhole = Effect.fn("fakeWatchTest.writeWhole")(function* (
  dir: string,
  deadlineSeconds: number,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(
    join(dir, "sandbox.json"),
    `${JSON.stringify(
      Schema.encodeSync(SandboxFile)(
        new SandboxFile({
          os: "linux",
          createdAt: new Date(0),
          idleSeconds: 2,
          maxLifeAt: new Date(Duration.toMillis(Duration.hours(1))),
        }),
      ),
    )}\n`,
  );
  yield* fs.writeFileString(join(dir, "deadline"), `${deadlineSeconds}\n`);
});

// The real FileSystem, but each Deadline read, once done, is offered to
// `reads`, and each delete try, once done, offers the clock's time at its
// start to `removes`. The watcher works on real I/O, so a test takes from these
// before it moves the clock.
const watchedFs = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const reads = yield* Queue.unbounded<string>();
  const removes = yield* Queue.unbounded<number>();
  const watched: FileSystem.FileSystem = {
    ...fs,
    readFileString: (path, encoding) =>
      fs
        .readFileString(path, encoding)
        .pipe(Effect.ensuring(Queue.offer(reads, path))),
    remove: (path, options) =>
      Effect.flatMap(Clock.currentTimeMillis, (startedAt) =>
        fs
          .remove(path, options)
          .pipe(Effect.ensuring(Queue.offer(removes, startedAt))),
      ),
  };
  return { fs, watched, reads, removes };
});

describe("fake watcher", () => {
  afterEach(cleanupEnvs);

  it("the fake deletes a Sandbox at its Deadline with no Caller", async () => {
    // Given: a Sandbox with a 2-second idle deadline; the create CLI has exited
    const env = makeEnv();
    const id = await makeSandbox(env, "fake", ["--idle", "2s"]);
    const name = id.slice("fake:".length);
    // When: the detached watcher deletes its folder
    await folderHolds(env.root, (names) => !names.includes(name));
    // Then
    const result = await runCli(env, ["exec", id, "--", "true"]);
    expect(result.stderr).toBe(
      `Sandbox ${id} is gone. Make a new one: proofbox create\n`,
    );
    expect(result.exitCode).toBe(125);
  });

  it.scoped(
    "the watcher reads an empty Deadline file again and deletes the Sandbox at its Deadline",
    () =>
      Effect.gen(function* () {
        // Given: a whole Sandbox whose Deadline file is still empty
        const { fs, watched, reads, removes } = yield* watchedFs;
        const root = yield* scopedTempDir("proofbox-fake-");
        const dir = join(root, "abc123");
        yield* fs.makeDirectory(dir, { recursive: true });
        yield* writeWhole(dir, 2);
        yield* fs.writeFileString(join(dir, "deadline"), "");
        // When: the watcher reads it, waits one retry, and reads the
        // Deadline, second 2, written meanwhile
        const fiber = yield* Effect.fork(
          watchSandbox(root, "abc123").pipe(
            Effect.provideService(FileSystem.FileSystem, watched),
          ),
        );
        yield* Queue.take(reads);
        const early = yield* Fiber.poll(fiber);
        const stillThere = yield* fs.exists(dir);
        yield* fs.writeFileString(join(dir, "deadline"), "2\n");
        yield* TestClock.adjust(Duration.seconds(1));
        yield* Queue.take(reads);
        yield* TestClock.adjust(Duration.seconds(1));
        const exit = yield* Fiber.await(fiber);
        // Then
        expect({
          early: Option.isNone(early),
          stillThere,
          removedAt: yield* Queue.take(removes),
          done: Exit.isSuccess(exit),
          gone: !(yield* fs.exists(dir)),
        }).toEqual({
          early: true,
          stillThere: true,
          removedAt: 2000,
          done: true,
          gone: true,
        });
      }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("the watcher tries a failed delete again after 1 s", () =>
    Effect.gen(function* () {
      // Given: a Sandbox past its Deadline, with a folder rm cannot empty
      const { fs, watched, removes } = yield* watchedFs;
      const root = yield* scopedTempDir("proofbox-fake-");
      const dir = join(root, "abc123");
      const locked = join(dir, "home", "locked");
      yield* fs.makeDirectory(locked, { recursive: true });
      yield* writeWhole(dir, 0);
      yield* fs.writeFileString(join(locked, "x"), "x");
      yield* fs.chmod(locked, 0o500);
      yield* Effect.addFinalizer(() =>
        fs.chmod(locked, 0o700).pipe(Effect.ignore),
      );
      // When: the first delete fails, then the folder can be emptied, and
      // the watcher tries again 1 s later
      const fiber = yield* Effect.fork(
        watchSandbox(root, "abc123").pipe(
          Effect.provideService(FileSystem.FileSystem, watched),
        ),
      );
      yield* Queue.take(removes);
      const early = yield* Fiber.poll(fiber);
      const stillThere = yield* fs.exists(join(locked, "x"));
      yield* fs.chmod(locked, 0o700);
      yield* TestClock.adjust(Duration.seconds(1));
      const exit = yield* Fiber.await(fiber);
      // Then
      expect({
        early: Option.isNone(early),
        stillThere,
        done: Exit.isSuccess(exit),
        gone: !(yield* fs.exists(dir)),
      }).toEqual({ early: true, stillThere: true, done: true, gone: true });
    }).pipe(Effect.provide(NodeContext.layer)),
  );
});
