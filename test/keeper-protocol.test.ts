import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "@effect/vitest";
import { Chunk, Effect, Stream } from "effect";
import { describe, expect } from "vitest";
import {
  LinkDroppedError,
  ProviderError,
  SandboxGoneError,
} from "../src/errors.ts";
import {
  readExecEvents,
  sendEvent,
  sendFailure,
} from "../src/keeper/protocol.ts";
import type { ExecEvent } from "../src/provider.ts";
import { scopedTempDir } from "./support/cli.ts";

// Two ends of one Unix socket: `keeper` sends as a Keeper does, `caller`
// reads as the CLI does. Gone with the test's scope.
const socketPair = Effect.gen(function* () {
  // macOS caps a socket path near 104 bytes, and its tmpdir is long.
  const dir = yield* scopedTempDir(
    "proofbox-protocol-",
    process.platform === "darwin" ? "/tmp" : tmpdir(),
  );
  return yield* Effect.acquireRelease(
    Effect.async<{
      readonly close: () => Promise<void>;
      readonly keeper: Socket;
      readonly caller: Socket;
    }>((resume) => {
      const path = join(dir, "k.sock");
      const server = createServer();
      server.listen(path, () => {
        const caller = createConnection({ path });
        server.once("connection", (keeper) =>
          resume(
            Effect.succeed({
              close: () =>
                new Promise<void>((done) => server.close(() => done())),
              keeper,
              caller,
            }),
          ),
        );
      });
    }),
    (pair) =>
      Effect.promise(() => {
        pair.keeper.destroy();
        pair.caller.destroy();
        return pair.close();
      }),
  );
});

const stdout = (text: string): ExecEvent => ({
  _tag: "Stdout",
  bytes: new TextEncoder().encode(text),
});

// An event as the test reads it: output as text, an exit as its code and
// kills.
const shown = (event: ExecEvent) =>
  event._tag === "Exit"
    ? event.kills === undefined
      ? [event._tag, event.code]
      : [event._tag, event.code, event.kills]
    : [event._tag, new TextDecoder().decode(event.bytes)];

describe("Keeper protocol", () => {
  it.scoped("events and errors cross the socket unchanged", () =>
    Effect.gen(function* () {
      // Given
      const [run, ...failing] = yield* Effect.all([
        socketPair,
        socketPair,
        socketPair,
        socketPair,
      ]);
      yield* sendEvent(run.keeper, "fake", stdout("hi"));
      yield* sendEvent(run.keeper, "fake", {
        _tag: "Stderr",
        bytes: new TextEncoder().encode("oops"),
      });
      yield* sendEvent(run.keeper, "fake", {
        _tag: "Exit",
        code: 3,
        kills: { before: 1, after: 2 },
      });
      const failures = [
        new SandboxGoneError({ id: "fake:gone1" }),
        new LinkDroppedError({ reason: "link dropped" }),
        new ProviderError({ provider: "fake", reason: "boom" }),
      ];
      yield* Effect.forEach(failing, ({ keeper }, index) =>
        sendFailure(keeper, "fake", failures[index]),
      );
      // When
      const events = yield* Stream.runCollect(
        readExecEvents(run.caller, "fake"),
      );
      const errors = yield* Effect.forEach(failing, ({ caller }) =>
        readExecEvents(caller, "fake").pipe(Stream.runDrain, Effect.flip),
      );
      // Then
      expect({
        events: Chunk.toReadonlyArray(events).map(shown),
        errors,
      }).toMatchObject({
        events: [
          ["Stdout", "hi"],
          ["Stderr", "oops"],
          ["Exit", 3, { before: 1, after: 2 }],
        ],
        errors: [
          { _tag: "SandboxGoneError", id: "fake:gone1" },
          { _tag: "LinkDroppedError", reason: "link dropped" },
          { _tag: "ProviderError", provider: "fake", reason: "boom" },
        ],
      });
    }),
  );

  it.scoped("replies end after the exit frame", () =>
    Effect.gen(function* () {
      // Given
      const { keeper, caller } = yield* socketPair;
      yield* sendEvent(keeper, "fake", stdout("hi"));
      yield* sendEvent(keeper, "fake", { _tag: "Exit", code: 0 });
      yield* sendEvent(keeper, "fake", stdout("late"));
      // When
      const events = yield* Stream.runCollect(readExecEvents(caller, "fake"));
      // Then
      expect(Chunk.toReadonlyArray(events).map(shown)).toEqual([
        ["Stdout", "hi"],
        ["Exit", 0],
      ]);
    }),
  );

  it.scoped("a socket that closes before the last frame fails as lost", () =>
    Effect.gen(function* () {
      // Given
      const { keeper, caller } = yield* socketPair;
      yield* sendEvent(keeper, "fake", stdout("hi"));
      keeper.end();
      // When
      const error = yield* readExecEvents(caller, "fake").pipe(
        Stream.runDrain,
        Effect.flip,
      );
      // Then
      expect({
        tag: error._tag,
        reason: error._tag === "KeeperLostError" ? error.reason : error.message,
      }).toEqual({
        tag: "KeeperLostError",
        reason: undefined,
      });
    }),
  );

  it.scoped("a line that does not decode fails with the decode error", () =>
    Effect.gen(function* () {
      // Given: a malformed line, which the protocol cannot send, so the
      // socket writes it raw
      const { keeper, caller } = yield* socketPair;
      keeper.end("not json\n");
      // When
      const error = yield* readExecEvents(caller, "fake").pipe(
        Stream.runDrain,
        Effect.flip,
      );
      // Then
      expect(error).toMatchObject({
        _tag: "ProviderError",
        provider: "fake",
        reason: `Unexpected token 'o', "not json" is not valid JSON`,
      });
    }),
  );
});
