import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { it as effectIt } from "@effect/vitest";
import {
  Chunk,
  ConfigProvider,
  Duration,
  Effect,
  Fiber,
  Layer,
  Ref,
  Stream,
  TestClock,
} from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { clickAt } from "../src/commands/click.ts";
import { dragFrom } from "../src/commands/drag.ts";
import { pressKey } from "../src/commands/key.ts";
import { setMark } from "../src/commands/mark.ts";
import { stopRecording } from "../src/commands/record.ts";
import { scrollAt } from "../src/commands/scroll.ts";
import { typeText } from "../src/commands/type.ts";
import {
  CaptureBlockedError,
  NothingChangedError,
  ProviderError,
} from "../src/errors.ts";
import { makeFakeProvider } from "../src/fake/fake-provider.ts";
import { Progress } from "../src/progress.ts";
import type { ExecEvent, ExecOptions, Provider } from "../src/provider.ts";
import {
  cleanupEnvs,
  makeEnv,
  makeSandbox,
  runCli,
  scopedTempDir,
} from "./support/cli.ts";
import { sleepsNear } from "./support/clock.ts";
import { commandOf, withCall } from "./support/connection.ts";
import { testLayers } from "./support/layers.ts";
import { nodeFs } from "./support/node-fs.ts";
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
  const base = makeFakeProvider({ fs: nodeFs, root, watch: "none" });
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
  return {
    ...base,
    offers: {
      ...base.offers,
      macos: {
        sizes: [{ cpu: 4, ramGb: 7 }],
        features: new Set(["desktop", "recording"]),
      },
    },
    connect: (sandbox) =>
      Effect.map(base.connect(sandbox), (connection) =>
        withCall(connection, (argv) => answer(commandOf(argv))),
      ),
  };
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
  more: {
    readonly shortProbe?: Stream.Stream<ExecEvent>;
    readonly scripts?: string[];
  } = {},
): Provider => {
  const base = makeFakeProvider({ fs: nodeFs, root, watch: "none" });
  const dir = "/var/lib/proofbox/recordings/1";
  const answer = (
    argv: ReadonlyArray<string>,
    options?: ExecOptions,
  ): Stream.Stream<ExecEvent, ProviderError> => {
    const [, action, remote, threshold] = argv;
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
    if (action === "build") {
      const chunks: Uint8Array[] = [];
      return Stream.unwrap(
        Effect.as(
          options?.stdin === undefined
            ? Effect.void
            : Stream.runForEach(options.stdin, (chunk) =>
                Effect.sync(() => {
                  chunks.push(chunk);
                }),
              ).pipe(
                Effect.andThen(() => {
                  more.scripts?.push(Buffer.concat(chunks).toString("utf8"));
                }),
              ),
          Stream.make(
            {
              _tag: "Stdout" as const,
              bytes: new TextEncoder().encode("1000"),
            },
            { _tag: "Exit" as const, code: 0 },
          ),
        ),
      );
    }
    if (action === "fetch" && remote === `${dir}/proof.mp4`) {
      return Stream.make(
        { _tag: "Stdout" as const, bytes: PNG_HEAD },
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
      return threshold === undefined ? probe : (more.shortProbe ?? probe);
    }
    return Stream.make({ _tag: "Exit" as const, code: 1 });
  };
  return {
    ...base,
    offers: {
      ...base.offers,
      macos: {
        sizes: [{ cpu: 4, ramGb: 7 }],
        features: new Set(["desktop", "recording"]),
      },
    },
    connect: (sandbox) =>
      Effect.map(base.connect(sandbox), (connection) =>
        withCall(connection, (argv, options) =>
          answer(commandOf(argv), options),
        ),
      ),
  };
};

// A fake Mac with one Step mark, whose Recording builds and downloads but
// whose Step label cannot be read.
const labelLessMac = (root: string): Provider => {
  const base = makeFakeProvider({ fs: nodeFs, root, watch: "none" });
  const dir = "/var/lib/proofbox/recordings/1";
  const answer = (argv: ReadonlyArray<string>): Stream.Stream<ExecEvent> => {
    const [, action, remote] = argv;
    const text = (body: string) =>
      Stream.make(
        { _tag: "Stdout" as const, bytes: new TextEncoder().encode(body) },
        { _tag: "Exit" as const, code: 0 },
      );
    if (action === "stop") {
      return text(
        `{"dir":"${dir}","start":1000,"stop":1010,"steps":1,"width":1440,"height":900}`,
      );
    }
    if (action === "probe") {
      return text("Duration: 00:00:10.00\n");
    }
    if (action === "build") {
      return text("1000");
    }
    if (action === "fetch" && remote === `${dir}/caption-1.txt`) {
      return Stream.make(
        {
          _tag: "Stderr" as const,
          bytes: new TextEncoder().encode("no such file"),
        },
        { _tag: "Exit" as const, code: 1 },
      );
    }
    if (action === "fetch" && remote?.startsWith(`${dir}/`) === true) {
      return Stream.make(
        { _tag: "Stdout" as const, bytes: PNG_HEAD },
        { _tag: "Exit" as const, code: 0 },
      );
    }
    // The Action log: no actions.
    return text("");
  };
  return {
    ...base,
    offers: {
      ...base.offers,
      macos: {
        sizes: [{ cpu: 4, ramGb: 7 }],
        features: new Set(["desktop", "recording"]),
      },
    },
    connect: (sandbox) =>
      Effect.map(base.connect(sandbox), (connection) =>
        withCall(connection, (argv) => answer(commandOf(argv))),
      ),
  };
};

// A fake Mac whose record helper takes every call with exit 0; `calls` gets
// the argv of each one.
const markingMac = (root: string, calls: string[][]): Provider => {
  const base = makeFakeProvider({ fs: nodeFs, root, watch: "none" });
  const answer = (argv: ReadonlyArray<string>): Stream.Stream<ExecEvent> => {
    calls.push([...argv]);
    return Stream.make({ _tag: "Exit" as const, code: 0 });
  };
  return {
    ...base,
    offers: {
      ...base.offers,
      macos: {
        sizes: [{ cpu: 4, ramGb: 7 }],
        features: new Set(["desktop", "recording"]),
      },
    },
    connect: (sandbox) =>
      Effect.map(base.connect(sandbox), (connection) =>
        withCall(connection, (argv) => answer(commandOf(argv))),
      ),
  };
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

describe("Recording and the Proof video", () => {
  afterEach(cleanupEnvs);

  effectIt.scoped(
    "click --mark sets the Step mark and clicks in one call",
    () =>
      Effect.flatMap(scopedTempDir("proofbox-fake-"), (root) => {
        const calls: string[][] = [];
        const mac = markingMac(root, calls);
        return Effect.gen(function* () {
          // Given: the stub Mac above
          const info = yield* mac.create({
            os: "macos",
            idle: Duration.minutes(5),
            maxLife: Duration.hours(1),
          });
          const id = `fake:${info.name}`;
          // When
          yield* clickAt({
            id,
            x: 640,
            y: 360,
            button: "left",
            pace: "fast",
            mark: "step 3: Click Save",
          });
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
        }).pipe(Effect.provide(layers(mac)));
      }),
  );

  effectIt.scoped("click --mark refuses an empty label and sends nothing", () =>
    Effect.flatMap(scopedTempDir("proofbox-fake-"), (root) => {
      const calls: string[][] = [];
      const mac = markingMac(root, calls);
      return Effect.gen(function* () {
        // Given: the stub Mac above
        const info = yield* mac.create({
          os: "macos",
          idle: Duration.minutes(5),
          maxLife: Duration.hours(1),
        });
        const id = `fake:${info.name}`;
        // When
        const error = yield* Effect.flip(
          clickAt({
            id,
            x: 640,
            y: 360,
            button: "left",
            pace: "fast",
            mark: "",
          }),
        );
        // Then
        expect({
          message: error.message,
          calls: calls.filter((argv) => argv[0]?.startsWith("/opt/proofbox/")),
        }).toEqual({
          message:
            'Bad Step mark "": use one line of text, for example "step 3: save the post"',
          calls: [],
        });
      }).pipe(Effect.provide(layers(mac)));
    }),
  );

  effectIt.scoped(
    "click --mark refuses a label with a line break and sends nothing",
    () =>
      Effect.flatMap(scopedTempDir("proofbox-fake-"), (root) => {
        const calls: string[][] = [];
        const mac = markingMac(root, calls);
        return Effect.gen(function* () {
          // Given: the stub Mac above
          const info = yield* mac.create({
            os: "macos",
            idle: Duration.minutes(5),
            maxLife: Duration.hours(1),
          });
          const id = `fake:${info.name}`;
          // When
          const error = yield* Effect.flip(
            clickAt({
              id,
              x: 640,
              y: 360,
              button: "left",
              pace: "fast",
              mark: "step 1\nSave",
            }),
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
        }).pipe(Effect.provide(layers(mac)));
      }),
  );

  effectIt.scoped(
    "click --mark cuts a label over 60 characters as mark does",
    () =>
      Effect.flatMap(scopedTempDir("proofbox-fake-"), (root) => {
        const calls: string[][] = [];
        const warnings: string[] = [];
        const mac = markingMac(root, calls);
        return Effect.gen(function* () {
          // Given: the stub Mac above
          const info = yield* mac.create({
            os: "macos",
            idle: Duration.minutes(5),
            maxLife: Duration.hours(1),
          });
          const id = `fake:${info.name}`;
          // When
          yield* clickAt({
            id,
            x: 640,
            y: 360,
            button: "left",
            pace: "fast",
            mark: "a".repeat(61),
          });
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
        }).pipe(Effect.provide(layers(mac, { warnings })));
      }),
  );

  effectIt.scoped(
    "type, key, scroll, and drag --mark each send one record act call",
    () =>
      Effect.flatMap(scopedTempDir("proofbox-fake-"), (root) => {
        const calls: string[][] = [];
        const mac = markingMac(root, calls);
        return Effect.gen(function* () {
          // Given: the stub Mac above
          const info = yield* mac.create({
            os: "macos",
            idle: Duration.minutes(5),
            maxLife: Duration.hours(1),
          });
          const id = `fake:${info.name}`;
          const common = { id, pace: "fast", mark: "step 1" } as const;
          // When
          yield* typeText({ ...common, text: "hi" });
          yield* pressKey({ ...common, keys: "Return" });
          yield* scrollAt({
            ...common,
            x: 640,
            y: 360,
            direction: "down",
            steps: 3,
          });
          yield* dragFrom({ ...common, x1: 100, y1: 100, x2: 300, y2: 300 });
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
        }).pipe(Effect.provide(layers(mac)));
      }),
  );

  effectIt.scoped("mark cuts a label over 60 characters to 60 and warns", () =>
    Effect.flatMap(scopedTempDir("proofbox-fake-"), (root) => {
      const calls: string[][] = [];
      const warnings: string[] = [];
      const mac = markingMac(root, calls);
      return Effect.gen(function* () {
        // Given: the stub Mac above
        const info = yield* mac.create({
          os: "macos",
          idle: Duration.minutes(5),
          maxLife: Duration.hours(1),
        });
        const id = `fake:${info.name}`;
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
      }).pipe(Effect.provide(layers(mac, { warnings })));
    }),
  );

  effectIt.scoped(
    "mark --wait cuts a reason over 60 characters to 60 and warns",
    () =>
      Effect.flatMap(scopedTempDir("proofbox-fake-"), (root) => {
        const calls: string[][] = [];
        const warnings: string[] = [];
        const mac = markingMac(root, calls);
        return Effect.gen(function* () {
          // Given: the stub Mac above
          const info = yield* mac.create({
            os: "macos",
            idle: Duration.minutes(5),
            maxLife: Duration.hours(1),
          });
          const id = `fake:${info.name}`;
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
        }).pipe(Effect.provide(layers(mac, { warnings })));
      }),
  );

  effectIt.scoped("mark cuts a label at a whole character", () =>
    Effect.flatMap(scopedTempDir("proofbox-fake-"), (root) => {
      const calls: string[][] = [];
      const warnings: string[] = [];
      const mac = markingMac(root, calls);
      return Effect.gen(function* () {
        // Given: the stub Mac above, and 61 characters that are 62 UTF-16 units
        const info = yield* mac.create({
          os: "macos",
          idle: Duration.minutes(5),
          maxLife: Duration.hours(1),
        });
        const id = `fake:${info.name}`;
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
      }).pipe(Effect.provide(layers(mac, { warnings })));
    }),
  );

  effectIt.scoped(
    "mark cuts before an emoji that would cross 60 characters",
    () =>
      Effect.flatMap(scopedTempDir("proofbox-fake-"), (root) => {
        const calls: string[][] = [];
        const warnings: string[] = [];
        const mac = markingMac(root, calls);
        return Effect.gen(function* () {
          // Given: the stub Mac above, and a thumbs-up with a skin tone, two
          // code points, at characters 60 and 61
          const info = yield* mac.create({
            os: "macos",
            idle: Duration.minutes(5),
            maxLife: Duration.hours(1),
          });
          const id = `fake:${info.name}`;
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
        }).pipe(Effect.provide(layers(mac, { warnings })));
      }),
  );

  effectIt.scoped(
    "mark cuts by code point when one character is over 60 code points",
    () =>
      Effect.flatMap(scopedTempDir("proofbox-fake-"), (root) => {
        const calls: string[][] = [];
        const warnings: string[] = [];
        const mac = markingMac(root, calls);
        return Effect.gen(function* () {
          // Given: the stub Mac above, and an `a` with 60 combining accents,
          // one character of 61 code points
          const info = yield* mac.create({
            os: "macos",
            idle: Duration.minutes(5),
            maxLife: Duration.hours(1),
          });
          const id = `fake:${info.name}`;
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
        }).pipe(Effect.provide(layers(mac, { warnings })));
      }),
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
    () =>
      Effect.flatMap(scopedTempDir("proofbox-fake-"), (root) => {
        const mac = blockedMac(root, "the capture stopped");
        return Effect.gen(function* () {
          // Given: the stub Mac above
          const info = yield* mac.create({
            os: "macos",
            idle: Duration.minutes(5),
            maxLife: Duration.hours(1),
          });
          const id = `fake:${info.name}`;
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
          expect(new Uint8Array(readFileSync(saved))).toEqual(PNG_HEAD);
        }).pipe(Effect.provide(layers(mac)));
      }),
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
      Effect.gen(function* () {
        // Given: the stub Mac above, whose blocked screen cannot be fetched
        const root = yield* scopedTempDir("proofbox-fake-");
        const dir = yield* scopedTempDir("proofbox-out-");
        const mac = blockedMac(root, "the capture stopped", screen);
        yield* Effect.gen(function* () {
          const info = yield* mac.create({
            os: "macos",
            idle: Duration.minutes(5),
            maxLife: Duration.hours(1),
          });
          const id = `fake:${info.name}`;
          // When
          const error = yield* Effect.flip(
            stopRecording({ id, out: join(dir, "proof.mp4") }),
          );
          // Then
          expect(error.message).toBe(
            `Recording on ${id} failed: the capture stopped, so no Proof video was made. Could not save the screen: ${reason}. Record the walk again.`,
          );
        }).pipe(Effect.provide(layers(mac)));
      }),
  );

  effectIt.scoped(
    "at a terminal record stop names a Proof screenshot whose label it cannot read",
    () =>
      Effect.flatMap(scopedTempDir("proofbox-fake-"), (root) => {
        const mac = labelLessMac(root);
        const hints: string[] = [];
        return Effect.gen(function* () {
          // Given: the stub Mac above
          const info = yield* mac.create({
            os: "macos",
            idle: Duration.minutes(5),
            maxLife: Duration.hours(1),
          });
          const id = `fake:${info.name}`;
          const dir = yield* scopedTempDir("proofbox-out-");
          const out = join(dir, "proof.mp4");
          const shot = join(dir, "proof-1.png");
          // When
          yield* stopRecording({ id, out });
          // Then: the paths print, and the screenshot's line has no label
          const output = yield* CapturedOutput;
          const stdout = yield* Ref.get(output.out);
          expect({
            stdout: Chunk.toReadonlyArray(stdout).join(""),
            shot: hints.at(-1),
          }).toEqual({
            stdout: `${out}\n${shot}\n`,
            shot: `Proof screenshot ${shot}, Step 1`,
          });
        }).pipe(Effect.provide(layers(mac, { terminal: true, hints })));
      }),
  );

  effectIt.scoped(
    "record stop --discard on a blocked Mac capture still names it",
    () =>
      Effect.flatMap(scopedTempDir("proofbox-fake-"), (root) => {
        const mac = blockedMac(root, "the capture stalled");
        return Effect.gen(function* () {
          // Given: the stub Mac above
          const info = yield* mac.create({
            os: "macos",
            idle: Duration.minutes(5),
            maxLife: Duration.hours(1),
          });
          const id = `fake:${info.name}`;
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
          rmSync(join(process.cwd(), "proof-blocked.png"), { force: true });
        }).pipe(Effect.provide(layers(mac)));
      }),
  );

  effectIt.scoped(
    "record stop gives the check 2 min plus the Recording's length",
    () =>
      Effect.flatMap(
        Effect.all([
          scopedTempDir("proofbox-fake-"),
          scopedTempDir("proofbox-runtime-"),
        ]),
        ([root, runtime]) => {
          const mac = stoppingMac(root, Stream.never);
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
            yield* sleepsNear(420_000);
            yield* TestClock.adjust("421 seconds");
            const error = yield* Fiber.join(fiber);
            // Then
            expect(
              error.message.startsWith(
                `Sandbox ${id} did not answer the record stop in 7 min.`,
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
        ]),
        ([root, runtime]) => {
          const mac = stoppingMac(
            root,
            Stream.concat(
              Stream.fromEffect(
                Effect.as(Effect.sleep("400 seconds"), {
                  _tag: "Stdout" as const,
                  bytes: new TextEncoder().encode(
                    "Duration: 00:05:00.00\nlavfi.freezedetect.freeze_start: 0\n",
                  ),
                }),
              ),
              Stream.make({ _tag: "Exit" as const, code: 0 }),
            ),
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
            yield* sleepsNear(400_000);
            yield* TestClock.adjust("401 seconds");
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
});

describe("record stop counts the Action log as change", () => {
  const stillProbe =
    "Duration: 00:05:00.00\nlavfi.freezedetect.freeze_start: 0\n";
  const clickLog =
    '{"t":1004,"kind":"mark","x":0,"y":0,"step":1}\n' +
    '{"t":1005,"kind":"click","x":720,"y":450}\n' +
    '{"t":1006,"kind":"mark","x":0,"y":0,"step":2}\n';

  // Runs `body` on a macos fake Sandbox from `stoppingMac` whose check
  // answers `probe`, whose short check answers `more.shortProbe`, and whose
  // Action log holds `actionLog`. `more.warnings` gets each warning, and
  // `more.scripts` each edit script.
  const onStoppedMac = <A, E, R>(
    probe: string,
    actionLog: string | null,
    body: (id: string, out: string) => Effect.Effect<A, E, R>,
    more: {
      readonly shortProbe?: string;
      readonly warnings?: string[];
      readonly scripts?: string[];
    } = {},
  ) =>
    Effect.flatMap(
      Effect.all([
        scopedTempDir("proofbox-fake-"),
        scopedTempDir("proofbox-runtime-"),
        scopedTempDir("proofbox-out-"),
      ]),
      ([root, runtime, dir]) => {
        const answer = (text: string) =>
          Stream.make(
            { _tag: "Stdout" as const, bytes: new TextEncoder().encode(text) },
            { _tag: "Exit" as const, code: 0 },
          );
        const mac = stoppingMac(root, answer(probe), actionLog, {
          ...(more.shortProbe === undefined
            ? {}
            : { shortProbe: answer(more.shortProbe) }),
          ...(more.scripts === undefined ? {} : { scripts: more.scripts }),
        });
        return Effect.gen(function* () {
          const info = yield* mac.create({
            os: "macos",
            idle: Duration.minutes(5),
            maxLife: Duration.hours(1),
          });
          return yield* body(`fake:${info.name}`, join(dir, "proof.mp4"));
        }).pipe(
          Effect.provide(
            layers(
              mac,
              more.warnings === undefined ? {} : { warnings: more.warnings },
            ),
          ),
          Effect.withConfigProvider(
            ConfigProvider.fromMap(
              new Map([["PROOFBOX_RUNTIME_DIR", runtime]]),
            ),
          ),
        );
      },
    );

  const stdoutOf = Effect.gen(function* () {
    const output = yield* CapturedOutput;
    const stdout = yield* Ref.get(output.out);
    return Chunk.toReadonlyArray(stdout).join("");
  });

  effectIt.scoped(
    "record stop makes a Proof video when a click changed too little for the screen check",
    () =>
      // Given: a 300 s Recording with one freeze from 0 and no end, as a
      // 44x24 switch flip gives, and one click between two Step marks
      onStoppedMac(stillProbe, clickLog, (id, out) =>
        Effect.gen(function* () {
          // When
          yield* stopRecording({ id, out });
          // Then
          expect(yield* stdoutOf).toBe(`${out}\n`);
        }),
      ),
  );

  effectIt.scoped(
    "record stop makes a Proof video when a key started a page load under 1 s",
    () =>
      // Given: 0.467 s of seen change, right after a key
      onStoppedMac(
        "Duration: 00:05:00.00\nlavfi.freezedetect.freeze_start: 0\nlavfi.freezedetect.freeze_end: 5.033\nlavfi.freezedetect.freeze_start: 5.5\n",
        '{"t":1004.6,"kind":"key","x":0,"y":0}\n',
        (id, out) =>
          Effect.gen(function* () {
            // When
            yield* stopRecording({ id, out });
            // Then
            expect(yield* stdoutOf).toBe(`${out}\n`);
          }),
      ),
  );

  effectIt.scoped(
    "record stop makes a Proof video from a right-click and Escape whose menu was never filmed",
    () =>
      // Given: no seen change, a right-click and an Escape in the Action log
      onStoppedMac(
        stillProbe,
        '{"t":1001,"kind":"click","x":720,"y":450}\n{"t":1003,"kind":"key","x":0,"y":0}\n',
        (id, out) =>
          Effect.gen(function* () {
            // When
            yield* stopRecording({ id, out });
            // Then
            expect(yield* stdoutOf).toBe(`${out}\n`);
          }),
      ),
  );

  effectIt.scoped(
    "record stop makes a Proof video from typing under 1 s that changed too little for the screen check",
    () =>
      // Given: no seen change, and two letters typed in 0.2 s
      onStoppedMac(
        stillProbe,
        '{"t":1005,"kind":"type","x":0,"y":0}\n{"t":1005.2,"kind":"typed","x":0,"y":0}\n',
        (id, out) =>
          Effect.gen(function* () {
            // When
            yield* stopRecording({ id, out });
            // Then
            expect(yield* stdoutOf).toBe(`${out}\n`);
          }),
      ),
  );

  effectIt.scoped(
    "record stop refuses a Recording whose only typing ended before it started",
    () =>
      // Given: no seen change, and typing that ended before the Recording
      onStoppedMac(
        stillProbe,
        '{"t":990,"kind":"type","x":0,"y":0}\n{"t":995,"kind":"typed","x":0,"y":0}\n',
        (id, out) =>
          Effect.gen(function* () {
            // When
            const error = yield* Effect.flip(stopRecording({ id, out }));
            // Then
            expect(error.message).toBe(
              `Recording on ${id}: nothing changed on screen, so no Proof video was made. The raw Recording stays at /var/lib/proofbox/recordings/1/raw.mkv; check the app is on screen, or set a mark if the screen should stay still, and record again.`,
            );
          }),
      ),
  );

  effectIt.scoped(
    "record stop makes a Proof video from typing that began before the Recording and ended in it",
    () =>
      // Given: no seen change, and typing from 995 to 1002
      onStoppedMac(
        stillProbe,
        '{"t":995,"kind":"type","x":0,"y":0}\n{"t":1002,"kind":"typed","x":0,"y":0}\n',
        (id, out) =>
          Effect.gen(function* () {
            // When
            yield* stopRecording({ id, out });
            // Then
            expect(yield* stdoutOf).toBe(`${out}\n`);
          }),
      ),
  );

  effectIt.scoped(
    "record stop refuses a Recording whose only typing line is an unclosed one from before it",
    () =>
      // Given: no seen change, and a type line from an earlier, failed type
      onStoppedMac(
        stillProbe,
        '{"t":990,"kind":"type","x":0,"y":0}\n',
        (id, out) =>
          Effect.gen(function* () {
            // When
            const error = yield* Effect.flip(stopRecording({ id, out }));
            // Then
            expect(error.message).toBe(
              `Recording on ${id}: nothing changed on screen, so no Proof video was made. The raw Recording stays at /var/lib/proofbox/recordings/1/raw.mkv; check the app is on screen, or set a mark if the screen should stay still, and record again.`,
            );
          }),
      ),
  );

  effectIt.scoped(
    "record stop makes a Proof video when the Action log holds only a Wait mark and no change was seen",
    () =>
      // Given: no seen change, and one Wait mark inside the Recording
      onStoppedMac(
        stillProbe,
        '{"t":1004,"kind":"wait","x":0,"y":0,"reason":"Wait for the heading \\"Privacy\\""}\n',
        (id, out) =>
          Effect.gen(function* () {
            // When
            yield* stopRecording({ id, out });
            // Then
            expect(yield* stdoutOf).toBe(`${out}\n`);
          }),
      ),
  );

  // Each hold label and each hold length in frames of an edit script.
  const holdsOf = (script: string | undefined) => ({
    labels: [...(script ?? "").matchAll(/:text=(.*?):expansion=none/g)].map(
      (match) => match[1],
    ),
    holds: [...(script ?? "").matchAll(/loop=loop=(\d+)/g)].map(
      (match) => match[1],
    ),
  });
  const shortWait =
    '{"t":1001.25,"kind":"wait","x":0,"y":0,"reason":"page settles"}\n';

  effectIt.scoped(
    "record stop shows the Wait mark reason of a still Recording under 3 s",
    () => {
      // Given: a 2.5 s Recording the 3 s check finds no Still part in, the
      // short check finds still from 0 to the end, and one Wait mark
      const warnings: string[] = [];
      const scripts: string[] = [];
      return onStoppedMac(
        "Duration: 00:00:02.50\n",
        shortWait,
        (id, out) =>
          Effect.gen(function* () {
            // When
            yield* stopRecording({ id, out });
            // Then
            expect({ warnings, ...holdsOf(scripts[0]) }).toEqual({
              warnings: [],
              labels: ["» 3 s later · page settles"],
              holds: ["119"],
            });
          }),
        {
          shortProbe:
            "Duration: 00:00:02.50\nlavfi.freezedetect.freeze_start: 0\n",
          warnings,
          scripts,
        },
      );
    },
  );

  effectIt.scoped(
    "record stop keeps the 3 s check for a Recording under 3 s that moved",
    () => {
      // Given: as above, but the short check finds a change in the first
      // 0.5 s
      const warnings: string[] = [];
      const scripts: string[] = [];
      return onStoppedMac(
        "Duration: 00:00:02.50\n",
        shortWait,
        (id, out) =>
          Effect.gen(function* () {
            // When
            yield* stopRecording({ id, out });
            // Then
            expect({ warnings, ...holdsOf(scripts[0]) }).toEqual({
              warnings: [
                'Wait mark "page settles" found no free Still part before the first Step mark',
              ],
              labels: [],
              holds: ["119"],
            });
          }),
        {
          shortProbe:
            "Duration: 00:00:02.50\nlavfi.freezedetect.freeze_start: 0.5\n",
          warnings,
          scripts,
        },
      );
    },
  );

  effectIt.scoped(
    "record stop makes a Proof video when the Action log holds only a Step mark and no change was seen",
    () =>
      // Given: no seen change, and one Step mark inside the Recording
      onStoppedMac(
        stillProbe,
        '{"t":1004,"kind":"mark","x":0,"y":0,"step":1}\n',
        (id, out) =>
          Effect.gen(function* () {
            // When
            yield* stopRecording({ id, out });
            // Then
            expect(yield* stdoutOf).toBe(`${out}\n`);
          }),
      ),
  );

  effectIt.scoped(
    "record stop refuses a Recording whose only Step mark was set before it started",
    () =>
      // Given: the Step mark case, with the mark 5 s before the Recording
      onStoppedMac(
        stillProbe,
        '{"t":995,"kind":"mark","x":0,"y":0,"step":1}\n',
        (id, out) =>
          Effect.gen(function* () {
            // When
            const error = yield* Effect.flip(stopRecording({ id, out }));
            // Then
            expect({ error: error._tag, video: existsSync(out) }).toEqual({
              error: "NothingChangedError",
              video: false,
            });
          }),
      ),
  );

  effectIt.scoped(
    "record stop refuses a Recording whose only Wait mark was set after it stopped",
    () =>
      // Given: the Wait mark case, with the mark 5 s after the Recording
      onStoppedMac(
        stillProbe,
        '{"t":1305,"kind":"wait","x":0,"y":0,"reason":"Wait for the heading \\"Privacy\\""}\n',
        (id, out) =>
          Effect.gen(function* () {
            // When
            const error = yield* Effect.flip(stopRecording({ id, out }));
            // Then
            expect({ error: error._tag, video: existsSync(out) }).toEqual({
              error: "NothingChangedError",
              video: false,
            });
          }),
      ),
  );

  effectIt.scoped(
    "record stop fails with the helper error when the Action log cannot be fetched",
    () =>
      // Given: the click Recording, with an Action log that cannot be fetched
      onStoppedMac(stillProbe, null, (id, out) =>
        Effect.gen(function* () {
          // When
          const error = yield* Effect.flip(stopRecording({ id, out }));
          // Then
          expect({
            error: error instanceof ProviderError,
            message: error.message,
            video: existsSync(out),
          }).toEqual({
            error: true,
            message:
              "Provider fake failed: Recording helper failed: no such file",
            video: false,
          });
        }),
      ),
  );
});
