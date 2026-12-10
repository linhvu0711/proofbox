import { join } from "node:path";
import { FileSystem } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { describe, expect } from "vitest";
import { withStartLock } from "../src/keeper/start-lock.ts";
import { scopedTempDir } from "./support/cli.ts";

describe("start-lock", () => {
  it.scopedLive(
    "a start lock that cannot be written gives the write error, not a busy Keeper",
    () =>
      Effect.gen(function* () {
        // Given: a live start lock in a dir that is read-only, writable
        // again before the temp folder goes
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* scopedTempDir("proofbox-start-lock-");
        const lock = join(dir, "fake-x.start-lock");
        yield* fs.makeDirectory(lock);
        yield* fs.writeFileString(
          join(lock, "owner"),
          `${process.pid}\nlive\n\n`,
        );
        yield* Effect.acquireRelease(fs.chmod(dir, 0o500), () =>
          Effect.orDie(fs.chmod(dir, 0o700)),
        );
        // When
        const error = yield* withStartLock(lock, "fake", Effect.void).pipe(
          Effect.flip,
        );
        // Then
        expect(error.reason).toMatch(/permission denied/);
      }).pipe(Effect.provide(NodeContext.layer)),
  );
});
