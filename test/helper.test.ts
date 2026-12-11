import { join } from "node:path";
import { FileSystem } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { it } from "@effect/vitest";
import {
  Chunk,
  ConfigProvider,
  Duration,
  Effect,
  Fiber,
  Queue,
  Ref,
  Stream,
  TestClock,
} from "effect";
import { describe, expect } from "vitest";
import type { CliOutput } from "../src/cli-output.ts";
import { clickAt } from "../src/commands/click.ts";
import { dragFrom } from "../src/commands/drag.ts";
import { pressKey } from "../src/commands/key.ts";
import { setMark } from "../src/commands/mark.ts";
import { startRecording, stopRecording } from "../src/commands/record.ts";
import { takeScreenshot } from "../src/commands/screenshot.ts";
import { scrollAt } from "../src/commands/scroll.ts";
import { typeText } from "../src/commands/type.ts";
import { LinkDroppedError } from "../src/errors.ts";
import { fetchHelper } from "../src/helper.ts";
import type { KeeperClient } from "../src/keeper/keeper-client.ts";
import { Progress } from "../src/progress.ts";
import type { ExecEvent, Providers } from "../src/provider.ts";
import { RECORD_HELPER } from "../src/recording-helper.ts";
import type { Style } from "../src/style.ts";
import { scopedTempDir } from "./support/cli.ts";
import { fakeMac } from "./support/fake-mac.ts";
import { noProgress, testLayers } from "./support/layers.ts";
import { CapturedOutput } from "./support/output.ts";
import { untilFile } from "./support/wait.ts";

const PNG_HEAD = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

type Answer = (
  argv: ReadonlyArray<string>,
) => Stream.Stream<ExecEvent, LinkDroppedError>;

// A fake Sandbox that reports itself as a Mac with a desktop, whose exec
// gives each helper call the answer `answer` returns, counts the calls,
// and offers each call's number to `called` as it starts.
const stubMac = (root: string, answer: Answer, called: Queue.Queue<number>) => {
  const calls = { exec: 0 };
  const mac = fakeMac(root, (command) =>
    Stream.suspend(() => {
      calls.exec += 1;
      Queue.unsafeOffer(called, calls.exec);
      return answer(command);
    }),
  );
  return { mac, calls };
};

// A stub Mac made at t=0, the runtime folder its Keeper log goes in, and
// the layers and config a command needs to reach it. Its idle time and
// life outlast every test, so a Deadline push the busy test machine runs
// late never lets it expire.
const macSandbox = (answer: Answer) =>
  Effect.gen(function* () {
    const root = yield* scopedTempDir("proofbox-fake-");
    const runtime = yield* scopedTempDir("proofbox-runtime-");
    const called = yield* Queue.unbounded<number>();
    const { mac, calls } = stubMac(root, answer, called);
    const info = yield* mac
      .create({
        os: "macos",
        idle: Duration.hours(1),
        maxLife: Duration.hours(2),
      })
      .pipe(Effect.provideService(Progress, noProgress));
    return {
      id: `fake:${info.name}`,
      log: join(runtime, `fake-${info.name}.log`),
      calls,
      called,
      provide: <A, E>(
        effect: Effect.Effect<
          A,
          E,
          | CliOutput
          | CapturedOutput
          | Providers
          | KeeperClient
          | Progress
          | Style
          | NodeContext.NodeContext
        >,
      ) =>
        effect.pipe(
          Effect.provide(testLayers(mac, { progress: Progress.Default })),
          Effect.withConfigProvider(
            ConfigProvider.fromMap(
              new Map([["PROOFBOX_RUNTIME_DIR", runtime]]),
            ),
          ),
        ),
    };
  });

const captured = (which: "out" | "err") =>
  Effect.gen(function* () {
    const output = yield* CapturedOutput;
    return Chunk.join(yield* Ref.get(output[which]), "");
  });

const stdout = (bytes: Uint8Array): ExecEvent => ({ _tag: "Stdout", bytes });
const exit = (code: number): ExecEvent => ({ _tag: "Exit", code });

// The first bytes of a PNG, then nothing more, ever: the Mac's stall.
const stalled: Answer = () =>
  Stream.concat(Stream.make(stdout(PNG_HEAD)), Stream.never);

describe("Helper call time limits", () => {
  it.scoped("a stalled screenshot fails after 2 min, twice", () =>
    Effect.gen(function* () {
      // Given
      const sandbox = yield* macSandbox(stalled);
      const out = join(yield* scopedTempDir("proofbox-out-"), "s.png");
      // When
      const error = yield* sandbox.provide(
        Effect.gen(function* () {
          const fiber = yield* Effect.fork(
            Effect.flip(takeScreenshot(sandbox.id, out)),
          );
          yield* Queue.take(sandbox.called);
          yield* TestClock.adjust(Duration.seconds(121));
          yield* Queue.take(sandbox.called);
          yield* TestClock.adjust(Duration.seconds(130));
          return yield* Fiber.join(fiber);
        }),
      );
      // Then
      expect(error.message).toBe(
        `Sandbox ${sandbox.id} did not answer the screenshot in 2m, twice. Try again in a minute. Keeper log: ${sandbox.log}`,
      );
    }),
  );

  it.scoped("a stalled screenshot writes no PNG", () =>
    Effect.gen(function* () {
      // Given
      const sandbox = yield* macSandbox(stalled);
      const out = join(yield* scopedTempDir("proofbox-out-"), "s.png");
      // When
      yield* sandbox.provide(
        Effect.gen(function* () {
          const fiber = yield* Effect.fork(
            Effect.flip(takeScreenshot(sandbox.id, out)),
          );
          yield* Queue.take(sandbox.called);
          yield* TestClock.adjust(Duration.seconds(121));
          yield* Queue.take(sandbox.called);
          yield* TestClock.adjust(Duration.seconds(130));
          return yield* Fiber.join(fiber);
        }),
      );
      // Then
      expect(yield* (yield* FileSystem.FileSystem).exists(out)).toBe(false);
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped(
    "a stalled screenshot prints the retry line before its second try",
    () =>
      Effect.gen(function* () {
        // Given
        const sandbox = yield* macSandbox(stalled);
        const out = join(yield* scopedTempDir("proofbox-out-"), "s.png");
        // When
        const printed = yield* sandbox.provide(
          Effect.gen(function* () {
            const fiber = yield* Effect.fork(
              Effect.flip(takeScreenshot(sandbox.id, out)),
            );
            yield* Queue.take(sandbox.called);
            yield* TestClock.adjust(Duration.seconds(121));
            yield* Queue.take(sandbox.called);
            const beforeSecondEnds = yield* captured("err");
            yield* TestClock.adjust(Duration.seconds(130));
            const error = yield* Fiber.join(fiber);
            return {
              beforeSecondEnds,
              err: yield* captured("err"),
              out: yield* captured("out"),
              error: error.message,
            };
          }),
        );
        // Then
        const retry =
          "proofbox: the screenshot did not answer in 2m; trying once more\n";
        expect(printed).toEqual({
          beforeSecondEnds: retry,
          err: retry,
          out: "",
          error: `Sandbox ${sandbox.id} did not answer the screenshot in 2m, twice. Try again in a minute. Keeper log: ${sandbox.log}`,
        });
      }),
  );

  it.scoped(
    "a Mac screenshot that takes 43 s succeeds with no retry line",
    () =>
      Effect.gen(function* () {
        // Given: the answer comes whole after 43 s
        const sandbox = yield* macSandbox(() =>
          Stream.concat(
            Stream.fromEffect(
              Effect.as(Effect.sleep(Duration.seconds(43)), stdout(PNG_HEAD)),
            ),
            Stream.make(exit(0)),
          ),
        );
        const out = join(yield* scopedTempDir("proofbox-out-"), "s.png");
        // When
        const err = yield* sandbox.provide(
          Effect.gen(function* () {
            const fiber = yield* Effect.fork(takeScreenshot(sandbox.id, out));
            yield* Queue.take(sandbox.called);
            yield* TestClock.adjust(Duration.seconds(44));
            yield* Fiber.join(fiber);
            return yield* captured("err");
          }),
        );
        // Then
        const png = yield* (yield* FileSystem.FileSystem).readFile(out);
        expect({ err, png: new Uint8Array(png) }).toEqual({
          err: "",
          png: PNG_HEAD,
        });
      }).pipe(Effect.provide(NodeContext.layer)),
  );

  type Needs =
    | CliOutput
    | Providers
    | KeeperClient
    | Progress
    | Style
    | NodeContext.NodeContext;
  interface Action {
    readonly name: string;
    readonly run: (
      id: string,
    ) => Effect.Effect<unknown, { readonly message: string }, Needs>;
  }

  const actions: ReadonlyArray<Action> = [
    {
      name: "click",
      run: (id: string) =>
        clickAt({ id, x: 1, y: 1, button: "left", pace: "fast" }),
    },
    {
      name: "type",
      run: (id: string) =>
        typeText({ id, text: "a", pace: "fast", letter: "0ms" }),
    },
    {
      name: "key",
      run: (id: string) => pressKey({ id, keys: "Return", pace: "fast" }),
    },
    {
      name: "scroll",
      run: (id: string) =>
        scrollAt({
          id,
          x: 1,
          y: 1,
          direction: "down",
          steps: 1,
          pace: "fast",
        }),
    },
    {
      name: "drag",
      run: (id: string) =>
        dragFrom({ id, x1: 1, y1: 1, x2: 2, y2: 2, pace: "fast" }),
    },
    {
      name: "mark",
      run: (id: string) => setMark({ id, label: "step", wait: false }),
    },
    { name: "record start", run: (id: string) => startRecording(id) },
    {
      name: "record stop",
      run: (id: string) => stopRecording({ id, discard: true }),
    },
  ];

  it.scoped.each(actions)(
    "a stalled action fails once and names itself: $name",
    ({ name, run }) =>
      Effect.gen(function* () {
        // Given: every helper call stalls
        const sandbox = yield* macSandbox(() => Stream.never);
        // When
        const error = yield* sandbox.provide(
          Effect.gen(function* () {
            const fiber = yield* Effect.fork(Effect.flip(run(sandbox.id)));
            yield* Queue.take(sandbox.called);
            yield* TestClock.adjust(Duration.seconds(121));
            yield* TestClock.adjust(Duration.seconds(200));
            return yield* Fiber.join(fiber);
          }),
        );
        // Then
        expect({ message: error.message, calls: sandbox.calls.exec }).toEqual({
          message: `Sandbox ${sandbox.id} did not answer the ${name} in 2m. The ${name} may have happened; take a screenshot to check before you try again. Keeper log: ${sandbox.log}`,
          calls: 1,
        });
      }),
  );

  const dropped = new LinkDroppedError({
    reason:
      "Could not connect to Sandbox x over SSH (the ssh link dropped mid-command). Try again in a minute.",
  });

  it.scoped.each(actions)(
    "an action cut off by a dropped link fails once and says it may have happened: $name",
    ({ name, run }) =>
      Effect.gen(function* () {
        // Given: the link drops while every helper call runs
        const sandbox = yield* macSandbox(() => Stream.fail(dropped));
        // When
        const error = yield* sandbox.provide(Effect.flip(run(sandbox.id)));
        // Then
        expect({ message: error.message, calls: sandbox.calls.exec }).toEqual({
          message: `Lost the link to Sandbox ${sandbox.id} during the ${name}. The ${name} may have happened; take a screenshot to check before you try again. Keeper log: ${sandbox.log}`,
          calls: 1,
        });
      }),
  );

  it.scoped(
    "a screenshot cut off by a dropped link keeps the link-lost text",
    () =>
      Effect.gen(function* () {
        // Given
        const sandbox = yield* macSandbox(() => Stream.fail(dropped));
        const out = join(yield* scopedTempDir("proofbox-out-"), "s.png");
        // When
        const error = yield* sandbox.provide(
          Effect.flip(takeScreenshot(sandbox.id, out)),
        );
        // Then
        expect({ message: error.message, calls: sandbox.calls.exec }).toEqual({
          message:
            "Could not connect to Sandbox x over SSH (the ssh link dropped mid-command). Try again in a minute.",
          calls: 1,
        });
      }),
  );

  it.scoped("a click gets 2 min plus its glide and settle", () =>
    Effect.gen(function* () {
      // Given: human pace, glide 400 ms and settle 700 ms
      const sandbox = yield* macSandbox(() => Stream.never);
      // When
      const error = yield* sandbox.provide(
        Effect.gen(function* () {
          const fiber = yield* Effect.fork(
            Effect.flip(
              clickAt({
                id: sandbox.id,
                x: 1,
                y: 1,
                button: "left",
                pace: "human",
              }),
            ),
          );
          yield* Queue.take(sandbox.called);
          yield* TestClock.adjust(Duration.seconds(122));
          return yield* Fiber.join(fiber);
        }),
      );
      // Then
      expect(error.message).toMatch(
        new RegExp(
          `^Sandbox ${sandbox.id} did not answer the click in 2m 1s\\.`,
        ),
      );
    }),
  );

  it.scoped("a drag gets 2 min plus two glides and its settle", () =>
    Effect.gen(function* () {
      // Given: human pace, glide 10 s and settle 5 s
      const sandbox = yield* macSandbox(() => Stream.never);
      // When
      const error = yield* sandbox.provide(
        Effect.gen(function* () {
          const fiber = yield* Effect.fork(
            Effect.flip(
              dragFrom({
                id: sandbox.id,
                x1: 1,
                y1: 1,
                x2: 2,
                y2: 2,
                pace: "human",
                glide: "10s",
                settle: "5s",
              }),
            ),
          );
          yield* Queue.take(sandbox.called);
          yield* TestClock.adjust(Duration.seconds(146));
          return yield* Fiber.join(fiber);
        }),
      );
      // Then
      expect(error.message).toMatch(
        new RegExp(
          `^Sandbox ${sandbox.id} did not answer the drag in 2m 25s\\.`,
        ),
      );
    }),
  );

  it.scoped("a key gets 2 min plus its settle", () =>
    Effect.gen(function* () {
      // Given: human pace, settle 5 s
      const sandbox = yield* macSandbox(() => Stream.never);
      // When
      const error = yield* sandbox.provide(
        Effect.gen(function* () {
          const fiber = yield* Effect.fork(
            Effect.flip(
              pressKey({
                id: sandbox.id,
                keys: "Return",
                pace: "human",
                settle: "5s",
              }),
            ),
          );
          yield* Queue.take(sandbox.called);
          yield* TestClock.adjust(Duration.seconds(126));
          return yield* Fiber.join(fiber);
        }),
      );
      // Then
      expect(error.message).toMatch(
        new RegExp(`^Sandbox ${sandbox.id} did not answer the key in 2m 5s\\.`),
      );
    }),
  );

  it.scoped(
    "a scroll gets 2 min plus its glide, 50 ms a step, and its settle",
    () =>
      Effect.gen(function* () {
        // Given: human pace, glide 10 s, settle 5 s, 100 steps
        const sandbox = yield* macSandbox(() => Stream.never);
        // When
        const error = yield* sandbox.provide(
          Effect.gen(function* () {
            const fiber = yield* Effect.fork(
              Effect.flip(
                scrollAt({
                  id: sandbox.id,
                  x: 1,
                  y: 1,
                  direction: "down",
                  steps: 100,
                  pace: "human",
                  glide: "10s",
                  settle: "5s",
                }),
              ),
            );
            yield* Queue.take(sandbox.called);
            yield* TestClock.adjust(Duration.seconds(141));
            return yield* Fiber.join(fiber);
          }),
        );
        // Then
        expect(error.message).toMatch(
          new RegExp(
            `^Sandbox ${sandbox.id} did not answer the scroll in 2m 20s\\.`,
          ),
        );
      }),
  );

  it.scoped(
    "a type of 59 letters at human pace gets 2 min plus its letters and settle",
    () =>
      Effect.gen(function* () {
        // Given: human pace, 59 letters at 100 ms and settle 700 ms
        const sandbox = yield* macSandbox(() => Stream.never);
        // When
        const error = yield* sandbox.provide(
          Effect.gen(function* () {
            const fiber = yield* Effect.fork(
              Effect.flip(
                typeText({
                  id: sandbox.id,
                  text: "abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz0123456",
                  pace: "human",
                }),
              ),
            );
            yield* Queue.take(sandbox.called);
            yield* TestClock.adjust(Duration.seconds(128));
            return yield* Fiber.join(fiber);
          }),
        );
        // Then
        expect(error.message).toMatch(
          new RegExp(
            `^Sandbox ${sandbox.id} did not answer the type in 2m 6s\\.`,
          ),
        );
      }),
  );

  it.scoped("a type that runs 150 s still succeeds", () =>
    Effect.gen(function* () {
      // Given: six letters at 25 s each
      const sandbox = yield* macSandbox(() =>
        Stream.fromEffect(
          Effect.as(Effect.sleep(Duration.seconds(150)), exit(0)),
        ),
      );
      // When
      const err = yield* sandbox.provide(
        Effect.gen(function* () {
          const fiber = yield* Effect.fork(
            typeText({
              id: sandbox.id,
              text: "abcdef",
              pace: "fast",
              letter: "25s",
              typeMax: "200s",
            }),
          );
          yield* Queue.take(sandbox.called);
          yield* TestClock.adjust(Duration.seconds(151));
          yield* Fiber.join(fiber);
          return yield* captured("err");
        }),
      );
      // Then
      expect(err).toBe("");
    }),
  );

  const fetchVideo = (id: string, dest: string) =>
    Effect.scoped(
      fetchHelper(id, RECORD_HELPER, "/x/proof.mp4", dest, {
        outcome: "no Proof video was made",
        name: "Proof video",
      }),
    );

  it.scoped(
    "a download that sends a chunk every 100 s for 500 s succeeds",
    () =>
      Effect.gen(function* () {
        // Given: five chunks of 8 bytes, 100 s apart
        const sandbox = yield* macSandbox(() =>
          Stream.concat(
            Stream.make(1, 2, 3, 4, 5).pipe(
              Stream.mapEffect(() =>
                Effect.as(
                  Effect.sleep(Duration.seconds(100)),
                  stdout(PNG_HEAD),
                ),
              ),
            ),
            Stream.make(exit(0)),
          ),
        );
        const dest = join(yield* scopedTempDir("proofbox-out-"), "proof.mp4");
        // When
        const err = yield* sandbox.provide(
          Effect.gen(function* () {
            const fiber = yield* Effect.fork(fetchVideo(sandbox.id, dest));
            yield* Queue.take(sandbox.called);
            for (let k = 1; k <= 5; k++) {
              // The bytes so far have reached the Caller, so its idle limit
              // counts from the last chunk when the clock moves.
              yield* untilFile(
                `${dest}.part`,
                (text) => (text?.length ?? 0) >= (k - 1) * PNG_HEAD.length,
              );
              yield* TestClock.adjust(Duration.seconds(100));
            }
            yield* Fiber.join(fiber);
            return yield* captured("err");
          }),
        );
        // Then
        const video = yield* (yield* FileSystem.FileSystem).readFile(dest);
        expect({ bytes: video.length, err }).toEqual({ bytes: 40, err: "" });
      }).pipe(Effect.provide(NodeContext.layer)),
  );

  const stalledFetch = (dest: string) =>
    Effect.gen(function* () {
      const sandbox = yield* macSandbox(stalled);
      const error = yield* sandbox.provide(
        Effect.gen(function* () {
          const fiber = yield* Effect.fork(
            Effect.flip(fetchVideo(sandbox.id, dest)),
          );
          yield* Queue.take(sandbox.called);
          yield* TestClock.adjust(Duration.seconds(121));
          yield* Queue.take(sandbox.called);
          yield* TestClock.adjust(Duration.seconds(130));
          return yield* Fiber.join(fiber);
        }),
      );
      return { sandbox, error };
    });

  it.scoped("a stalled download tries once more and fails", () =>
    Effect.gen(function* () {
      // Given: one chunk, then nothing more
      const dest = join(yield* scopedTempDir("proofbox-out-"), "proof.mp4");
      // When
      const { sandbox, error } = yield* stalledFetch(dest);
      // Then
      expect(error.message).toBe(
        `Sandbox ${sandbox.id} sent no bytes of the Proof video for 2m, twice. Try again in a minute. Keeper log: ${sandbox.log}`,
      );
    }),
  );

  it.scoped("a stalled download that still writes to stderr gives up", () =>
    Effect.gen(function* () {
      // Given: one chunk, then only a stderr line every 50 s
      const sandbox = yield* macSandbox(() =>
        Stream.concat(
          Stream.make(stdout(PNG_HEAD)),
          Stream.repeatEffect(
            Effect.as(Effect.sleep(Duration.seconds(50)), {
              _tag: "Stderr" as const,
              bytes: new TextEncoder().encode("still here\n"),
            }),
          ),
        ),
      );
      const dest = join(yield* scopedTempDir("proofbox-out-"), "proof.mp4");
      // When
      const error = yield* sandbox.provide(
        Effect.gen(function* () {
          const fiber = yield* Effect.fork(
            Effect.flip(fetchVideo(sandbox.id, dest)),
          );
          yield* Queue.take(sandbox.called);
          yield* TestClock.adjust(Duration.seconds(121));
          yield* Queue.take(sandbox.called);
          yield* TestClock.adjust(Duration.seconds(130));
          return yield* Fiber.join(fiber);
        }),
      );
      // Then
      expect(error.message).toBe(
        `Sandbox ${sandbox.id} sent no bytes of the Proof video for 2m, twice. Try again in a minute. Keeper log: ${sandbox.log}`,
      );
    }),
  );

  it.scoped("a failed download leaves no .part file", () =>
    Effect.gen(function* () {
      // Given: one chunk, then nothing more
      const dest = join(yield* scopedTempDir("proofbox-out-"), "proof.mp4");
      // When
      yield* stalledFetch(dest);
      // Then
      const fs = yield* FileSystem.FileSystem;
      expect(yield* fs.exists(`${dest}.part`)).toBe(false);
    }).pipe(Effect.provide(NodeContext.layer)),
  );
});
