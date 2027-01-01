import { join } from "node:path";
import { chdir, cwd } from "node:process";
import { FileSystem } from "@effect/platform";
import { it as effectIt } from "@effect/vitest";
import {
  Chunk,
  ConfigProvider,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Queue,
  Ref,
  type Scope,
  Stream,
  TestClock,
} from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { setMark } from "../src/commands/mark.ts";
import { stopRecording } from "../src/commands/record.ts";
import {
  CaptureBlockedError,
  NothingChangedError,
  ProviderError,
} from "../src/errors.ts";
import { runPixelAction } from "../src/pixel.ts";
import { Progress } from "../src/progress.ts";
import type { ExecEvent, Provider } from "../src/provider.ts";
import {
  cleanupEnvs,
  makeEnv,
  makeSandbox,
  runCli,
  scopedTempDir,
} from "./support/cli.ts";
import { fakeMac } from "./support/fake-mac.ts";
import { testLayers } from "./support/layers.ts";
import {
  CapturedOutput,
  testOutput,
  testTerminalOutput,
} from "./support/output.ts";

const PNG_HEAD = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

// A fake Sandbox that reports itself as a Mac, whose exec answers
// `/opt/proofbox/record stop` with a blocked-capture report and `fetch`
// with one PNG header, or with `screen`.
const blockedMac = (
  root: string,
  blocked: string,
  screen: Stream.Stream<ExecEvent, ProviderError> = Stream.make(
    { _tag: "Stdout" as const, bytes: PNG_HEAD },
    { _tag: "Exit" as const, code: 0 },
  ),
): Provider => {
  const answer = (argv: ReadonlyArray<string>) => {
    const [, action, remote] = argv;
    if (action === "stop") {
      return Stream.make(
        {
          _tag: "Stdout" as const,
          bytes: new TextEncoder().encode(
            `{"dir":"/var/lib/proofbox/recordings/1","start":1,"stop":5,"steps":0,"width":1280,"height":800,"blocked":"${blocked}"}`,
          ),
        },
        { _tag: "Exit" as const, code: 0 },
      );
    }
    if (
      action === "fetch" &&
      remote === "/var/lib/proofbox/recordings/1/blocked.png"
    ) {
      return screen;
    }
    return Stream.make({ _tag: "Exit" as const, code: 1 });
  };
  return fakeMac(root, answer);
};

// A fake Mac whose Recording ran 300 s (start 1000, stop 1300), whose check
// (`probe`) answers with `probe`, and whose Action log holds `actionLog`;
// a `null` Action log cannot be fetched. The short check, a probe with a
// threshold, answers with `more.shortProbe`, else with `probe`. The Proof
// video builds, and `more.scripts` gets each edit script, and downloads.
const stoppingMac = (
  root: string,
  probe: Stream.Stream<ExecEvent>,
  actionLog: string | null = "",
): Provider => {
  const answer = (
    argv: ReadonlyArray<string>,
  ): Stream.Stream<ExecEvent, ProviderError> => {
    const [, action, remote] = argv;
    if (action === "fetch" && remote === "/var/lib/proofbox/action-log.jsonl") {
      return actionLog === null
        ? Stream.make(
            {
              _tag: "Stderr" as const,
              bytes: new TextEncoder().encode("no such file"),
            },
            { _tag: "Exit" as const, code: 1 },
          )
        : Stream.make(
            {
              _tag: "Stdout" as const,
              bytes: new TextEncoder().encode(actionLog),
            },
            { _tag: "Exit" as const, code: 0 },
          );
    }
    if (action === "stop") {
      return Stream.make(
        {
          _tag: "Stdout" as const,
          bytes: new TextEncoder().encode(
            '{"dir":"/var/lib/proofbox/recordings/1","start":1000,"stop":1300,"steps":0,"width":1440,"height":900}',
          ),
        },
        { _tag: "Exit" as const, code: 0 },
      );
    }
    if (action === "probe") {
      return probe;
    }
    return Stream.make({ _tag: "Exit" as const, code: 1 });
  };
  return fakeMac(root, answer);
};

// A fake Mac with `steps` Step marks, whose Recording builds and whose Proof
// video downloads; `fetch` answers the download of each other file of it.
const builtMac = (
  root: string,
  steps: number,
  fetch: (file: string) => Stream.Stream<ExecEvent>,
): Provider => {
  const dir = "/var/lib/proofbox/recordings/1";
  const text = (body: string) =>
    Stream.make(
      { _tag: "Stdout" as const, bytes: new TextEncoder().encode(body) },
      { _tag: "Exit" as const, code: 0 },
    );
  const answer = (argv: ReadonlyArray<string>): Stream.Stream<ExecEvent> => {
    const [, action, remote] = argv;
    if (action === "stop") {
      return text(
        `{"dir":"${dir}","start":1000,"stop":1010,"steps":${steps},"width":1440,"height":900}`,
      );
    }
    if (action === "probe") {
      return text("Duration: 00:00:10.00\n");
    }
    if (action === "build") {
      return text("1000");
    }
    if (action === "fetch" && remote?.startsWith(`${dir}/`) === true) {
      const file = remote.slice(dir.length + 1);
      return file === "proof.mp4" ? PNG : fetch(file);
    }
    // The Action log: no actions.
    return text("");
  };
  return fakeMac(root, answer);
};

const PNG: Stream.Stream<ExecEvent> = Stream.make(
  { _tag: "Stdout" as const, bytes: PNG_HEAD },
  { _tag: "Exit" as const, code: 0 },
);

// A fake Mac with one Step mark, whose Step label cannot be read.
const labelLessMac = (root: string): Provider =>
  builtMac(root, 1, (file) =>
    file === "caption-1.txt"
      ? Stream.make(
          {
            _tag: "Stderr" as const,
            bytes: new TextEncoder().encode("no such file"),
          },
          { _tag: "Exit" as const, code: 1 },
        )
      : PNG,
  );

// A fake Mac whose record helper takes every call with exit 0; `calls` gets
// the argv of each one.
const markingMac = (root: string, calls: string[][]): Provider => {
  const answer = (argv: ReadonlyArray<string>): Stream.Stream<ExecEvent> => {
    calls.push([...argv]);
    return Stream.make({ _tag: "Exit" as const, code: 0 });
  };
  return fakeMac(root, answer);
};

// `terminal`: the look is on. `hints` gets each hint line, and `warnings`
// each warning.
const layers = (
  mac: Provider,
  options: {
    readonly terminal?: boolean;
    readonly hints?: string[];
    readonly warnings?: string[];
  } = {},
) => {
  return testLayers(mac, {
    output: options.terminal === true ? testTerminalOutput(100) : testOutput,
    progress: Layer.succeed(
      Progress,
      new Progress({
        step: (_label, effect) => effect,
        warn: (text) =>
          Effect.sync(() => {
            options.warnings?.push(text);
          }),
        note: () => Effect.void,
        done: () => Effect.void,
        // A hint can be work that makes its text; run it, as Progress does
        // with the look on.
        hint: (text) =>
          (typeof text === "string" ? Effect.succeed(text) : text).pipe(
            Effect.flatMap((line) =>
              Effect.sync(() => {
                options.hints?.push(line);
              }),
            ),
          ),
      }),
    ),
  });
};

// A stub Mac from make, in its own scoped temp folder, made with a 5 min
// idle time and a 1 h life; body runs with its id under layers(mac, options).
const onMac = Effect.fn("record.onMac")(function* (
  make: (root: string) => Provider,
  body: (
    id: string,
  ) => Effect.Effect<
    unknown,
    unknown,
    Layer.Layer.Success<ReturnType<typeof layers>> | Scope.Scope
  >,
  options: Parameters<typeof layers>[1] = {},
) {
  const root = yield* scopedTempDir("proofbox-fake-");
  const mac = make(root);
  return yield* Effect.gen(function* () {
    const info = yield* mac.create({
      os: "macos",
      idle: Duration.minutes(5),
      maxLife: Duration.hours(1),
    });
    return yield* body(`fake:${info.name}`);
  }).pipe(Effect.provide(layers(mac, options)));
});

describe("Recording and the Proof video", () => {
  afterEach(cleanupEnvs);

  effectIt.scoped(
    "click --mark sets the Step mark and clicks in one call",
    () => {
      const calls: string[][] = [];
      return onMac(
        (root) => markingMac(root, calls),
        (id) =>
          Effect.gen(function* () {
            // Given: the stub Mac above
            // When
            yield* runPixelAction(
              id,
              { _tag: "Click", x: 640, y: 360, button: "left" },
              { pace: "fast", mark: "step 3: Click Save" },
            );
            // Then
            expect(
              calls.filter((argv) => argv[0]?.startsWith("/opt/proofbox/")),
            ).toEqual([
              [
                "/opt/proofbox/record",
                "act",
                "step 3: Click Save",
                "click",
                "640",
                "360",
                "1",
                "0",
                "0",
                "0",
              ],
            ]);
          }),
      );
    },
  );

  effectIt.scoped(
    "click --mark refuses an empty label and sends nothing",
    () => {
      const calls: string[][] = [];
      return onMac(
        (root) => markingMac(root, calls),
        (id) =>
          Effect.gen(function* () {
            // Given: the stub Mac above
            // When
            const error = yield* Effect.flip(
              runPixelAction(
                id,
                { _tag: "Click", x: 640, y: 360, button: "left" },
                { pace: "fast", mark: "" },
              ),
            );
            // Then
            expect({
              message: error.message,
              calls: calls.filter((argv) =>
                argv[0]?.startsWith("/opt/proofbox/"),
              ),
            }).toEqual({
              message:
                'Bad Step mark "": use one line of text, for example "step 3: save the post"',
              calls: [],
            });
          }),
      );
    },
  );

  effectIt.scoped(
    "click --mark refuses a label with a line break and sends nothing",
    () => {
      const calls: string[][] = [];
      return onMac(
        (root) => markingMac(root, calls),
        (id) =>
          Effect.gen(function* () {
            // Given: the stub Mac above
            // When
            const error = yield* Effect.flip(
              runPixelAction(
                id,
                { _tag: "Click", x: 640, y: 360, button: "left" },
                { pace: "fast", mark: "step 1\nSave" },
              ),
            );
            // Then
            expect({
              message: error.message,
              calls: calls.filter((argv) =>
                argv[0]?.startsWith("/opt/proofbox/"),
              ),
            }).toEqual({
              message:
                'Bad Step mark "step 1\nSave": use one line of text, for example "step 3: save the post"',
              calls: [],
            });
          }),
      );
    },
  );

  effectIt.scoped(
    "click --mark cuts a label over 60 characters as mark does",
    () => {
      const calls: string[][] = [];
      const warnings: string[] = [];
      return onMac(
        (root) => markingMac(root, calls),
        (id) =>
          Effect.gen(function* () {
            // Given: the stub Mac above
            // When
            yield* runPixelAction(
              id,
              { _tag: "Click", x: 640, y: 360, button: "left" },
              { pace: "fast", mark: "a".repeat(61) },
            );
            // Then
            expect({
              calls: calls.filter((argv) =>
                argv[0]?.startsWith("/opt/proofbox/"),
              ),
              warnings,
            }).toEqual({
              calls: [
                [
                  "/opt/proofbox/record",
                  "act",
                  "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                  "click",
                  "640",
                  "360",
                  "1",
                  "0",
                  "0",
                  "0",
                ],
              ],
              warnings: [
                'Step mark cut to 60 characters: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"',
              ],
            });
          }),
        { warnings },
      );
    },
  );

  effectIt.scoped(
    "type, key, scroll, and drag --mark each send one record act call",
    () => {
      const calls: string[][] = [];
      return onMac(
        (root) => markingMac(root, calls),
        (id) =>
          Effect.gen(function* () {
            // Given: the stub Mac above
            const common = { pace: "fast", mark: "step 1" } as const;
            // When
            yield* runPixelAction(
              id,
              { _tag: "Type", text: "hi" },
              { ...common },
            );
            yield* runPixelAction(
              id,
              { _tag: "Key", keys: "Return" },
              { ...common },
            );
            yield* runPixelAction(
              id,
              { _tag: "Scroll", x: 640, y: 360, direction: "down", steps: 3 },
              { ...common },
            );
            yield* runPixelAction(
              id,
              { _tag: "Drag", x1: 100, y1: 100, x2: 300, y2: 300 },
              { ...common },
            );
            // Then
            expect(
              calls.filter((argv) => argv[0]?.startsWith("/opt/proofbox/")),
            ).toEqual([
              [
                "/opt/proofbox/record",
                "act",
                "step 1",
                "type",
                "12",
                "0",
                "0",
                "hi",
              ],
              [
                "/opt/proofbox/record",
                "act",
                "step 1",
                "key",
                "Return",
                "0",
                "0",
              ],
              [
                "/opt/proofbox/record",
                "act",
                "step 1",
                "scroll",
                "640",
                "360",
                "5",
                "3",
                "0",
                "0",
                "0",
              ],
              [
                "/opt/proofbox/record",
                "act",
                "step 1",
                "drag",
                "100",
                "100",
                "300",
                "300",
                "0",
                "0",
                "0",
              ],
            ]);
          }),
      );
    },
  );

  effectIt.scoped(
    "a Pixel action that fails in the Recording helper says so",
    () =>
      onMac(
        (root) =>
          fakeMac(root, (argv) =>
            argv[0] === "/opt/proofbox/record" && argv[1] === "act"
              ? Stream.make(
                  {
                    _tag: "Stderr" as const,
                    bytes: new TextEncoder().encode(
                      "xdotool: cannot open display\n",
                    ),
                  },
                  { _tag: "Exit" as const, code: 1 },
                )
              : Stream.make({ _tag: "Exit" as const, code: 0 }),
          ),
        (id) =>
          Effect.gen(function* () {
            // Given: a stub Mac whose record act fails with exit 1
            // When
            const error = yield* Effect.flip(
              runPixelAction(
                id,
                { _tag: "Click", x: 640, y: 360, button: "left" },
                { pace: "fast", mark: "step 1" },
              ),
            );
            // Then
            expect(error.message).toBe(
              "Provider fake failed: Recording helper failed: xdotool: cannot open display",
            );
          }),
      ),
  );

  effectIt.scoped(
    "mark cuts a label over 60 characters to 60 and warns",
    () => {
      const calls: string[][] = [];
      const warnings: string[] = [];
      return onMac(
        (root) => markingMac(root, calls),
        (id) =>
          Effect.gen(function* () {
            // Given: the stub Mac above
            // When
            yield* setMark({ id, label: "a".repeat(61), wait: false });
            // Then
            expect({
              marks: calls.filter((argv) => argv[1] === "mark"),
              warnings,
            }).toEqual({
              marks: [
                [
                  "/opt/proofbox/record",
                  "mark",
                  "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                ],
              ],
              warnings: [
                'Step mark cut to 60 characters: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"',
              ],
            });
          }),
        { warnings },
      );
    },
  );

  effectIt.scoped(
    "mark --wait cuts a reason over 60 characters to 60 and warns",
    () => {
      const calls: string[][] = [];
      const warnings: string[] = [];
      return onMac(
        (root) => markingMac(root, calls),
        (id) =>
          Effect.gen(function* () {
            // Given: the stub Mac above
            // When
            yield* setMark({ id, label: "a".repeat(61), wait: true });
            // Then
            expect({
              waits: calls.filter((argv) => argv[1] === "wait"),
              warnings,
            }).toEqual({
              waits: [
                [
                  "/opt/proofbox/record",
                  "wait",
                  '"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"',
                ],
              ],
              warnings: [
                'Wait mark cut to 60 characters: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"',
              ],
            });
          }),
        { warnings },
      );
    },
  );

  effectIt.scoped("mark cuts a label at a whole character", () => {
    const calls: string[][] = [];
    const warnings: string[] = [];
    return onMac(
      (root) => markingMac(root, calls),
      (id) =>
        Effect.gen(function* () {
          // Given: the stub Mac above, and 61 characters that are 62 UTF-16 units
          // When
          yield* setMark({ id, label: `${"a".repeat(58)}✔👍b`, wait: false });
          // Then
          expect({
            marks: calls.filter((argv) => argv[1] === "mark"),
            warnings,
          }).toEqual({
            marks: [
              [
                "/opt/proofbox/record",
                "mark",
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa✔👍",
              ],
            ],
            warnings: [
              'Step mark cut to 60 characters: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa✔👍"',
            ],
          });
        }),
      { warnings },
    );
  });

  effectIt.scoped(
    "mark cuts before an emoji that would cross 60 characters",
    () => {
      const calls: string[][] = [];
      const warnings: string[] = [];
      return onMac(
        (root) => markingMac(root, calls),
        (id) =>
          Effect.gen(function* () {
            // Given: the stub Mac above, and a thumbs-up with a skin tone, two
            // code points, at characters 60 and 61
            // When
            yield* setMark({ id, label: `${"a".repeat(59)}👍🏽`, wait: false });
            // Then
            expect({
              marks: calls.filter((argv) => argv[1] === "mark"),
              warnings,
            }).toEqual({
              marks: [
                [
                  "/opt/proofbox/record",
                  "mark",
                  "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                ],
              ],
              warnings: [
                'Step mark cut to 60 characters: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"',
              ],
            });
          }),
        { warnings },
      );
    },
  );

  effectIt.scoped(
    "mark cuts by code point when one character is over 60 code points",
    () => {
      const calls: string[][] = [];
      const warnings: string[] = [];
      return onMac(
        (root) => markingMac(root, calls),
        (id) =>
          Effect.gen(function* () {
            // Given: the stub Mac above, and an `a` with 60 combining accents,
            // one character of 61 code points
            // When
            yield* setMark({
              id,
              label: `a${"\u0301".repeat(60)}`,
              wait: false,
            });
            // Then: the mark keeps `a` and 59 accents, never an empty label
            expect({
              marks: calls.filter((argv) => argv[1] === "mark"),
              warnings,
            }).toEqual({
              marks: [
                ["/opt/proofbox/record", "mark", `a${"\u0301".repeat(59)}`],
              ],
              warnings: [
                `Step mark cut to 60 characters: "a${"\u0301".repeat(59)}"`,
              ],
            });
          }),
        { warnings },
      );
    },
  );

  it("mark refuses an empty label", async () => {
    // Given
    const env = makeEnv();
    const id = await makeSandbox(env, "fake");
    // When
    const result = await runCli(env, ["mark", id, ""]);
    // Then
    expect({ code: result.exitCode, stderr: result.stderr }).toEqual({
      code: 125,
      stderr:
        'Bad Step mark "": use one line of text, for example "step 3: save the post"\n',
    });
  });

  it("click --mark refuses an empty label", async () => {
    // Given
    const env = makeEnv();
    const id = await makeSandbox(env, "fake");
    // When
    const result = await runCli(env, ["click", id, "640", "360", "--mark", ""]);
    // Then
    expect({ code: result.exitCode, stderr: result.stderr }).toEqual({
      code: 125,
      stderr:
        'Bad Step mark "": use one line of text, for example "step 3: save the post"\n',
    });
  });

  it("click --mark refuses a label with a line break", async () => {
    // Given
    const env = makeEnv();
    const id = await makeSandbox(env, "fake");
    // When
    const result = await runCli(env, [
      "click",
      id,
      "640",
      "360",
      "--mark",
      "step 1\nstep 2",
    ]);
    // Then
    expect({ code: result.exitCode, stderr: result.stderr }).toEqual({
      code: 125,
      stderr:
        'Bad Step mark "step 1\nstep 2": use one line of text, for example "step 3: save the post"\n',
    });
  });

  it("mark refuses a label with a line break", async () => {
    // Given
    const env = makeEnv();
    const id = await makeSandbox(env, "fake");
    // When
    const result = await runCli(env, ["mark", id, "step 1\nstep 2"]);
    // Then
    expect({ code: result.exitCode, stderr: result.stderr }).toEqual({
      code: 125,
      stderr:
        'Bad Step mark "step 1\nstep 2": use one line of text, for example "step 3: save the post"\n',
    });
  });

  it("record stop refuses a bad --max-size", async () => {
    // Given
    const env = makeEnv();
    const id = await makeSandbox(env, "fake");
    // When
    const result = await runCli(env, [
      "record",
      "stop",
      id,
      "--out",
      "/tmp/p.mp4",
      "--max-size",
      "10KB",
    ]);
    // Then
    expect(result.exitCode).toBe(125);
    expect(result.stderr).toBe(
      'Bad --max-size "10KB": use a whole number with MB or GB, for example 800MB\n',
    );
  });

  it("record stop needs --out or --discard", async () => {
    // Given
    const env = makeEnv();
    const id = await makeSandbox(env, "fake");
    // When
    const result = await runCli(env, ["record", "stop", id]);
    // Then
    expect(result.exitCode).toBe(125);
    expect(result.stderr).toBe(
      "record stop needs --out <file>, or --discard to make no Proof video\n",
    );
  });

  it("record stop takes --out or --discard, not both", async () => {
    // Given
    const env = makeEnv();
    const id = await makeSandbox(env, "fake");
    // When
    const result = await runCli(env, [
      "record",
      "stop",
      id,
      "--out",
      "/tmp/p.mp4",
      "--discard",
    ]);
    // Then
    expect(result.exitCode).toBe(125);
    expect(result.stderr).toBe(
      "record stop takes --out <file> or --discard, not both\n",
    );
  });

  effectIt.scoped(
    "record stop on a blocked Mac capture names it and downloads the screen",
    () => {
      return onMac(
        (root) => blockedMac(root, "the capture stopped"),
        (id) =>
          Effect.gen(function* () {
            // Given: the stub Mac above
            const dir = yield* scopedTempDir("proofbox-out-");
            // When
            const error = yield* Effect.flip(
              stopRecording({ id, out: join(dir, "proof.mp4") }),
            );
            // Then
            const saved = join(dir, "proof-blocked.png");
            expect(error).toBeInstanceOf(CaptureBlockedError);
            expect(error.message).toBe(
              `Recording on ${id} failed: the capture stopped, so no Proof video was made. Saved the screen to ${saved}. Record the walk again.`,
            );
            const png = yield* (yield* FileSystem.FileSystem).readFile(saved);
            expect(new Uint8Array(png)).toEqual(PNG_HEAD);
          }),
      );
    },
  );

  effectIt.scoped.each([
    {
      case: "a stderr line",
      screen: Stream.make(
        {
          _tag: "Stderr" as const,
          bytes: new TextEncoder().encode(
            "cat: /var/lib/proofbox/recordings/1/blocked.png: No such file or directory\n",
          ),
        },
        { _tag: "Exit" as const, code: 1 },
      ),
      reason:
        "cat: /var/lib/proofbox/recordings/1/blocked.png: No such file or directory",
    },
    {
      case: "no stderr",
      screen: Stream.make({
        _tag: "Exit" as const,
        code: 2,
      }),
      reason: "exit 2",
    },
    {
      case: "a failed call",
      screen: Stream.fail(
        new ProviderError({ provider: "fake", reason: "link dropped" }),
      ),
      reason: "Provider fake failed: link dropped",
    },
  ])(
    "record stop on a blocked Mac capture whose screen cannot be fetched says why ($case)",
    ({ screen, reason }) =>
      // Given: the stub Mac above, whose blocked screen cannot be fetched
      onMac(
        (root) => blockedMac(root, "the capture stopped", screen),
        (id) =>
          Effect.gen(function* () {
            const dir = yield* scopedTempDir("proofbox-out-");
            // When
            const error = yield* Effect.flip(
              stopRecording({ id, out: join(dir, "proof.mp4") }),
            );
            // Then
            expect(error.message).toBe(
              `Recording on ${id} failed: the capture stopped, so no Proof video was made. Could not save the screen: ${reason}. Record the walk again.`,
            );
          }),
      ),
  );

  effectIt.scoped(
    "at a terminal record stop names a Proof screenshot whose label it cannot read",
    () => {
      const hints: string[] = [];
      return onMac(
        (root) => labelLessMac(root),
        (id) =>
          Effect.gen(function* () {
            // Given: the stub Mac above
            const dir = yield* scopedTempDir("proofbox-out-");
            const out = join(dir, "proof.mp4");
            const shot = join(dir, "proof-1.png");
            // When
            yield* stopRecording({ id, out });
            // Then: the paths print, and the screenshot's line has no label
            const output = yield* CapturedOutput;
            const stdout = yield* Ref.get(output.out);
            expect({
              stdout: Chunk.join(stdout, ""),
              shot: hints.at(-1),
            }).toEqual({
              stdout: `${out}\n${shot}\n`,
              shot: `Proof screenshot ${shot}, Step 1`,
            });
          }),
        { terminal: true, hints },
      );
    },
  );

  effectIt.scoped("record stop downloads at most six files at once", () =>
    Effect.gen(function* () {
      // Given: a Mac with 4 Steps, so 8 files, whose downloads wait for the
      // gate
      const gate = yield* Deferred.make<void>();
      const started = yield* Queue.unbounded<string>();
      const running = yield* Ref.make(0);
      const most = yield* Ref.make(0);
      const gated = (file: string) =>
        PNG.pipe(
          Stream.onStart(
            Ref.updateAndGet(running, (n) => n + 1).pipe(
              Effect.flatMap((n) => Ref.update(most, (m) => Math.max(m, n))),
              Effect.zipRight(Queue.offer(started, file)),
              Effect.zipRight(Deferred.await(gate)),
              Effect.zipRight(Ref.update(running, (n) => n - 1)),
            ),
          ),
        );
      yield* onMac(
        (root) => builtMac(root, 4, gated),
        (id) =>
          Effect.gen(function* () {
            const dir = yield* scopedTempDir("proofbox-out-");
            // When
            const stop = yield* Effect.fork(
              stopRecording({ id, out: join(dir, "proof.mp4"), json: true }),
            );
            yield* Queue.takeN(started, 6);
            // The clock moves once every fiber waits, so a seventh download
            // that could start has started.
            yield* TestClock.adjust(Duration.seconds(1));
            yield* Deferred.succeed(gate, undefined);
            yield* Fiber.join(stop);
          }),
      );
      // Then
      expect(yield* Ref.get(most)).toBe(6);
    }),
  );

  effectIt.scoped(
    "record stop --discard on a blocked Mac capture still names it",
    () => {
      return onMac(
        (root) => blockedMac(root, "the capture stalled"),
        (id) =>
          Effect.gen(function* () {
            // Given: the stub Mac above. A discard writes the blocked screen
            // to the current folder and refuses --out, so the test runs from
            // a temp one; the old folder is back before the temp one goes.
            const dir = yield* scopedTempDir("proofbox-out-");
            yield* Effect.acquireRelease(
              Effect.sync(() => {
                const back = cwd();
                chdir(dir);
                return back;
              }),
              (back) => Effect.sync(() => chdir(back)),
            );
            // When
            const error = yield* Effect.flip(
              stopRecording({ id, discard: true }),
            );
            // Then
            expect(error).toBeInstanceOf(CaptureBlockedError);
            expect(
              error.message.startsWith(
                `Recording on ${id} failed: the capture stalled, so no Proof video was made.`,
              ),
            ).toBe(true);
            const png = yield* (yield* FileSystem.FileSystem).readFile(
              join(dir, "proof-blocked.png"),
            );
            expect(new Uint8Array(png)).toEqual(PNG_HEAD);
          }),
      );
    },
  );

  effectIt.scoped(
    "record stop gives the check 2 min plus the Recording's length",
    () =>
      Effect.flatMap(
        Effect.all([
          scopedTempDir("proofbox-fake-"),
          scopedTempDir("proofbox-runtime-"),
          Deferred.make<void>(),
        ]),
        ([root, runtime, probing]) => {
          const mac = stoppingMac(
            root,
            Stream.never.pipe(
              Stream.onStart(Deferred.succeed(probing, undefined)),
            ),
          );
          return Effect.gen(function* () {
            // Given: a 300 s Recording whose check never answers, on a Sandbox
            // that outlasts the test
            const info = yield* mac.create({
              os: "macos",
              idle: Duration.hours(1),
              maxLife: Duration.hours(2),
            });
            const id = `fake:${info.name}`;
            const dir = yield* scopedTempDir("proofbox-out-");
            // When
            const fiber = yield* Effect.fork(
              Effect.flip(stopRecording({ id, out: join(dir, "proof.mp4") })),
            );
            yield* Deferred.await(probing);
            yield* TestClock.adjust(Duration.seconds(421));
            const error = yield* Fiber.join(fiber);
            // Then
            expect(
              error.message.startsWith(
                `Sandbox ${id} did not answer the record stop in 7m.`,
              ),
            ).toBe(true);
          }).pipe(
            Effect.provide(layers(mac)),
            Effect.withConfigProvider(
              ConfigProvider.fromMap(
                new Map([["PROOFBOX_RUNTIME_DIR", runtime]]),
              ),
            ),
          );
        },
      ),
  );

  effectIt.scoped(
    "record stop accepts a check that takes 400 s on a 5 min Recording",
    () =>
      Effect.flatMap(
        Effect.all([
          scopedTempDir("proofbox-fake-"),
          scopedTempDir("proofbox-runtime-"),
          Deferred.make<void>(),
        ]),
        ([root, runtime, probing]) => {
          const mac = stoppingMac(
            root,
            Stream.concat(
              Stream.fromEffect(
                Effect.as(Effect.sleep(Duration.seconds(400)), {
                  _tag: "Stdout" as const,
                  bytes: new TextEncoder().encode(
                    "Duration: 00:05:00.00\nlavfi.freezedetect.freeze_start: 0\n",
                  ),
                }),
              ),
              Stream.make({ _tag: "Exit" as const, code: 0 }),
            ).pipe(Stream.onStart(Deferred.succeed(probing, undefined))),
          );
          return Effect.gen(function* () {
            // Given: a 300 s Recording whose check answers after 400 s, on a
            // Sandbox that outlasts the test
            const info = yield* mac.create({
              os: "macos",
              idle: Duration.hours(1),
              maxLife: Duration.hours(2),
            });
            const id = `fake:${info.name}`;
            const dir = yield* scopedTempDir("proofbox-out-");
            // When
            const fiber = yield* Effect.fork(
              Effect.flip(stopRecording({ id, out: join(dir, "proof.mp4") })),
            );
            yield* Deferred.await(probing);
            yield* TestClock.adjust(Duration.seconds(401));
            const error = yield* Fiber.join(fiber);
            // Then
            expect(error).toBeInstanceOf(NothingChangedError);
          }).pipe(
            Effect.provide(layers(mac)),
            Effect.withConfigProvider(
              ConfigProvider.fromMap(
                new Map([["PROOFBOX_RUNTIME_DIR", runtime]]),
              ),
            ),
          );
        },
      ),
  );

  effectIt.scoped(
    "record stop fails with the helper error when the Action log cannot be fetched",
    () =>
      Effect.flatMap(
        Effect.all([
          scopedTempDir("proofbox-runtime-"),
          scopedTempDir("proofbox-out-"),
        ]),
        ([runtime, dir]) =>
          onMac(
            (root) =>
              stoppingMac(
                root,
                Stream.make(
                  {
                    _tag: "Stdout" as const,
                    bytes: new TextEncoder().encode(
                      "Duration: 00:05:00.00\nlavfi.freezedetect.freeze_start: 0\n",
                    ),
                  },
                  { _tag: "Exit" as const, code: 0 },
                ),
                null,
              ),
            (id) =>
              Effect.gen(function* () {
                // Given: a 300 s still Recording, with an Action log that
                // cannot be fetched
                const out = join(dir, "proof.mp4");
                // When
                const error = yield* Effect.flip(stopRecording({ id, out }));
                // Then
                const video = yield* (yield* FileSystem.FileSystem).exists(out);
                expect({
                  error: error instanceof ProviderError,
                  message: error.message,
                  video,
                }).toEqual({
                  error: true,
                  message:
                    "Provider fake failed: Recording helper failed: no such file",
                  video: false,
                });
              }),
          ).pipe(
            Effect.withConfigProvider(
              ConfigProvider.fromMap(
                new Map([["PROOFBOX_RUNTIME_DIR", runtime]]),
              ),
            ),
          ),
      ),
  );
});
