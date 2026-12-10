import { join } from "node:path";
import { FileSystem } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { describe, expect } from "vitest";
import {
  type KeeperLogEntry,
  keeperLogLine,
  programOf,
  writeKeeperLog,
} from "../src/keeper/keeper-log.ts";
import { scopedTempDir } from "./support/cli.ts";

const tempLog = Effect.map(scopedTempDir("proofbox-log-"), (dir) =>
  join(dir, "fake-abc123.log"),
);

const entry: KeeperLogEntry = {
  at: new Date("2026-10-01T08:28:54.960Z"),
  kind: "exec",
  program: programOf(["/opt/proofbox/pixel", "screenshot"]),
  out: 5603328,
  err: 22,
  exit: undefined,
  firstMs: 118400,
  tookMs: 120000,
  ended: "gave up",
};

describe("Keeper log", () => {
  it.scoped("a log line holds the program, bytes, exit, times, and end", () =>
    Effect.gen(function* () {
      // Given
      const path = yield* tempLog;
      // When
      yield* writeKeeperLog(path, entry);
      // Then
      expect(yield* (yield* FileSystem.FileSystem).readFileString(path)).toBe(
        "2026-10-01T08:28:54Z exec pixel screenshot out=5603328 err=22 exit=- first=118.4s took=120.0s gave up\n",
      );
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it("a command that wrote no output shows no first-byte time", () => {
    // Given
    const silent: KeeperLogEntry = {
      ...entry,
      program: programOf(["/opt/proofbox/pixel", "key"]),
      out: 0,
      err: 0,
      exit: 0,
      firstMs: undefined,
      tookMs: 1500,
      ended: "done",
    };
    // When
    const line = keeperLogLine(silent);
    // Then
    expect(line).toBe(
      "2026-10-01T08:28:54Z exec pixel key out=0 err=0 exit=0 first=- took=1.5s done\n",
    );
  });

  it("a pixel line names the sub-command and not the text", () => {
    // Given
    const argv = [
      "/opt/proofbox/pixel",
      "type",
      "80",
      "700",
      "0",
      "s3cret-text",
    ];
    // When
    const program = programOf(argv);
    // Then
    expect(program).toBe("pixel type");
  });

  it.scoped("the log file is mode 600", () =>
    Effect.gen(function* () {
      // Given: no log yet
      const path = yield* tempLog;
      // When
      yield* writeKeeperLog(path, entry);
      // Then
      const info = yield* (yield* FileSystem.FileSystem).stat(path);
      expect(info.mode & 0o777).toBe(0o600);
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("a log past 1 MB moves to .log.1 and a new one starts", () =>
    Effect.gen(function* () {
      // Given: a full log
      const fs = yield* FileSystem.FileSystem;
      const path = yield* tempLog;
      yield* fs.writeFileString(path, "x".repeat(1_048_576));
      // When
      yield* writeKeeperLog(path, entry);
      // Then
      const info = yield* fs.stat(`${path}.1`);
      const log = yield* fs.readFileString(path);
      expect({
        old: Number(info.size),
        lines: log.split("\n").length - 1,
      }).toEqual({ old: 1_048_576, lines: 1 });
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("two writes at a full log keep both lines and the old file", () =>
    Effect.gen(function* () {
      // Given: a full log
      const fs = yield* FileSystem.FileSystem;
      const path = yield* tempLog;
      yield* fs.writeFileString(path, "x".repeat(1_048_576));
      // When: two requests end together
      yield* Effect.all(
        [writeKeeperLog(path, entry), writeKeeperLog(path, entry)],
        {
          concurrency: "unbounded",
        },
      );
      // Then
      const info = yield* fs.stat(`${path}.1`);
      const log = yield* fs.readFileString(path);
      expect({
        old: Number(info.size),
        lines: log.split("\n").length - 1,
      }).toEqual({ old: 1_048_576, lines: 2 });
    }).pipe(Effect.provide(NodeContext.layer)),
  );
});
