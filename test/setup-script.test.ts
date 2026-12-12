import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { FileSystem } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Chunk, ConfigProvider, Effect, Ref } from "effect";
import { afterEach, describe, expect } from "vitest";
import { createSandbox } from "../src/commands/create.ts";
import { makeFakeProvider } from "../src/fake/fake-provider.ts";
import { holdSandbox } from "../src/held-sandbox.ts";
import type { Provider } from "../src/provider.ts";
import type { SandboxFiles } from "../src/sandbox-file.ts";
import { runSetupScript } from "../src/setup-script.ts";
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

  it.scoped.each([
    {
      name: "exit 3",
      script: "#!/bin/sh\necho one\necho two\nexit 3\n",
      error:
        "Setup script failed with exit code 3; its last 50 lines are above. This Sandbox was deleted; fix it and create again.",
      stderr: "one\ntwo\n",
    },
    {
      name: "unreadable Setup env",
      script: '#!/bin/sh\nchmod 000 "$PROOFBOX_ENV"\n',
      error:
        "Could not read <state>/setup-env-raw in Sandbox <id>: sh exited 1. This Sandbox was deleted; fix it and create again.",
      stderr: "",
    },
  ])(
    "a failed Setup script step prints its lines and deletes the Sandbox once ($name)",
    ({ script: content, error, stderr }) =>
      Effect.gen(function* () {
        // Given: a fake Provider that counts deletes, a Work folder, and a
        // Setup script that fails its step
        const deletes = yield* Ref.make(0);
        const work = makeGitFolder({ committed: { "a.txt": "a\n" } });
        const script = join(
          yield* scopedTempDir("proofbox-setup-"),
          "setup.sh",
        );
        yield* (yield* FileSystem.FileSystem).writeFileString(script, content);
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
            error: error.message.replace(
              / \/\S+\/(\S+) in Sandbox \S+:/,
              " <state>/$1 in Sandbox <id>:",
            ),
            stderr: Chunk.join(yield* Ref.get(output.err), ""),
          };
        }).pipe(onCountedFake(deletes));
        // Then
        expect({ ...result, deletes: yield* Ref.get(deletes) }).toEqual({
          error,
          stderr,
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

  // Each row is a Sandbox state that makes one Setup script file fail: a
  // folder where the file goes, or a Setup script that makes the file
  // $PROOFBOX_ENV names unreadable. The fake keeps these files on local
  // disk, and the suite runs with no root.
  const fileFailures: ReadonlyArray<{
    readonly file: string;
    readonly action: "read" | "write";
    readonly folderAt: keyof SandboxFiles | undefined;
    readonly script: string;
  }> = [
    {
      file: "setup",
      action: "write",
      folderAt: "setupScript",
      script: "#!/bin/sh\necho ok\n",
    },
    {
      file: "setup-env-raw",
      action: "read",
      folderAt: undefined,
      script: '#!/bin/sh\nchmod 000 "$PROOFBOX_ENV"\n',
    },
    {
      file: "setup-env",
      action: "write",
      folderAt: "setupEnv",
      script: "#!/bin/sh\necho ok\n",
    },
  ];

  it.scoped.each(fileFailures)(
    "a failed Sandbox file read or write in the Setup script step fails with a Sandbox file error ($file)",
    ({ file, action, folderAt, script }) =>
      Effect.gen(function* () {
        // Given: a Sandbox whose state makes one Setup script file fail
        const error = yield* Effect.gen(function* () {
          yield* createSandbox({ os: "linux", provider: "fake" });
          const output = yield* CapturedOutput;
          const id = Chunk.join(yield* Ref.get(output.out), "").trim();
          const held = yield* holdSandbox(id);
          if (folderAt !== undefined) {
            yield* (yield* FileSystem.FileSystem).makeDirectory(
              held.files[folderAt],
              { recursive: true },
            );
          }
          // When
          return yield* Effect.flip(
            runSetupScript(held, new TextEncoder().encode(script)),
          );
        }).pipe(onCountedFake(yield* Ref.make(0)));
        // Then
        expect({
          tag: error._tag,
          action: "action" in error ? error.action : "",
          file: "path" in error ? basename(error.path) : "",
        }).toEqual({ tag: "SandboxFileError", action, file });
      }).pipe(Effect.provide(NodeContext.layer)),
  );
});
