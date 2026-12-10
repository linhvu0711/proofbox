import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSystem } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Chunk, ConfigProvider, Effect, Ref } from "effect";
import { afterEach, describe, expect } from "vitest";
import { createSandbox } from "../src/commands/create.ts";
import { makeFakeProvider } from "../src/fake/fake-provider.ts";
import type { Provider } from "../src/provider.ts";
import { cleanupEnvs, makeGitFolder, scopedTempDir } from "./support/cli.ts";
import { testLayers } from "./support/layers.ts";
import { nodeFs } from "./support/node-fs.ts";
import { CapturedOutput } from "./support/output.ts";

// Runs the effect on a fake Provider whose delete adds one to `deletes`
// each time it runs. Its folders go when the effect ends.
const onCountedFake =
  (deletes: Ref.Ref<number>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const base = makeFakeProvider({
        fs: nodeFs,
        root: yield* scopedTempDir("proofbox-fake-"),
        watch: "none",
      });
      const provider: Provider = {
        ...base,
        delete: (sandbox) =>
          Ref.update(deletes, (count) => count + 1).pipe(
            Effect.zipRight(base.delete(sandbox)),
          ),
      };
      // Its own runtime dir and no HOME: create marks itself nowhere real.
      const runtime = yield* scopedTempDir(
        "proofbox-runtime-",
        process.platform === "darwin" ? "/tmp" : tmpdir(),
      );
      return yield* effect.pipe(
        Effect.withConfigProvider(
          ConfigProvider.fromMap(new Map([["PROOFBOX_RUNTIME_DIR", runtime]])),
        ),
        Effect.provide(testLayers(provider)),
      );
    }).pipe(Effect.scoped);

describe("Setup script", () => {
  afterEach(cleanupEnvs);

  it.scoped(
    "a failed Setup script prints its lines and deletes the Sandbox once",
    () =>
      Effect.gen(function* () {
        // Given: a fake Provider that counts deletes, a Work folder, and a
        // Setup script that prints two lines, then exits 3
        const deletes = yield* Ref.make(0);
        const work = makeGitFolder({ committed: { "a.txt": "a\n" } });
        const script = join(
          yield* scopedTempDir("proofbox-setup-"),
          "setup.sh",
        );
        yield* (yield* FileSystem.FileSystem).writeFileString(
          script,
          "#!/bin/sh\necho one\necho two\nexit 3\n",
        );
        // When
        const result = yield* Effect.gen(function* () {
          const error = yield* createSandbox({
            os: "linux",
            provider: "fake",
            work,
            setup: script,
          }).pipe(Effect.flip);
          const output = yield* CapturedOutput;
          return {
            error: { tag: error._tag, code: "code" in error ? error.code : -1 },
            stderr: Chunk.join(yield* Ref.get(output.err), ""),
          };
        }).pipe(onCountedFake(deletes));
        // Then
        expect({ ...result, deletes: yield* Ref.get(deletes) }).toEqual({
          error: { tag: "SetupScriptFailedError", code: 3 },
          stderr: "one\ntwo\n",
          deletes: 1,
        });
      }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped(
    "a Setup script line with no line end keeps its first 65,536 characters",
    () =>
      Effect.gen(function* () {
        // Given: a Setup script that prints b, then 70,000 a's with no line
        // end, then exits 3
        const deletes = yield* Ref.make(0);
        const work = makeGitFolder({ committed: { "a.txt": "a\n" } });
        const script = join(
          yield* scopedTempDir("proofbox-setup-"),
          "setup.sh",
        );
        yield* (yield* FileSystem.FileSystem).writeFileString(
          script,
          "#!/bin/sh\nprintf b\nhead -c 70000 /dev/zero | tr '\\0' a\nexit 3\n",
        );
        // When
        const stderr = yield* Effect.gen(function* () {
          yield* createSandbox({
            os: "linux",
            provider: "fake",
            work,
            setup: script,
          }).pipe(Effect.flip);
          const output = yield* CapturedOutput;
          return Chunk.join(yield* Ref.get(output.err), "");
        }).pipe(onCountedFake(deletes));
        // Then
        expect(stderr).toBe(`b${"a".repeat(65_535)}\n`);
      }).pipe(Effect.provide(NodeContext.layer)),
  );
});
