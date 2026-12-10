import { join } from "node:path";
import { FileSystem } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { describe, expect } from "vitest";
import { writeOut } from "../src/pixel.ts";
import { scopedTempDir } from "./support/cli.ts";

describe("Pixel output", () => {
  it.scoped("writeOut saves the bytes at the path", () =>
    Effect.gen(function* () {
      // Given
      const path = join(yield* scopedTempDir("proofbox-pixel-"), "shot.png");
      // When
      yield* writeOut(path, new Uint8Array([1, 2, 3]));
      // Then
      const bytes = yield* (yield* FileSystem.FileSystem).readFile(path);
      expect([...bytes]).toEqual([1, 2, 3]);
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("writeOut into a missing folder fails with OutFileError", () =>
    Effect.gen(function* () {
      // Given
      const path = join(
        yield* scopedTempDir("proofbox-pixel-"),
        "missing",
        "shot.png",
      );
      // When
      const error = yield* Effect.flip(writeOut(path, new Uint8Array([1])));
      // Then
      expect(error._tag).toBe("OutFileError");
      expect(error.reason).toBe(
        `ENOENT: no such file or directory, open '${path}'`,
      );
    }).pipe(Effect.provide(NodeContext.layer)),
  );
});
