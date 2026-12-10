import { tmpdir } from "node:os";
import { it } from "@effect/vitest";
import { Chunk, ConfigProvider, Effect, Ref } from "effect";
import { afterEach, describe, expect } from "vitest";
import { CliOutput } from "../src/cli-output.ts";
import { createSandbox } from "../src/commands/create.ts";
import { execInSandbox } from "../src/commands/exec.ts";
import { makeFakeProvider } from "../src/fake/fake-provider.ts";
import { type Provider, SandboxInfo } from "../src/provider.ts";
import {
  cleanupEnvs,
  makeEnv,
  makeSandbox,
  runCli,
  scopedTempDir,
} from "./support/cli.ts";
import { testLayers } from "./support/layers.ts";
import { nodeFs } from "./support/node-fs.ts";
import { CapturedOutput } from "./support/output.ts";

// A fake Sandbox of the given OS; its size follows from the OS. A command
// raises its memory-kill count with `echo 1 > ../memory-kills`, from the
// Sandbox's home folder.
// Runs the effect on it; its folders go when the effect ends.
const onFake =
  (os: "linux" | "macos" = "macos") =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const root = yield* scopedTempDir("proofbox-fake-");
      const base = makeFakeProvider({ fs: nodeFs, root, watch: "none" });
      const size = os === "macos" ? { cpu: 4, ramGb: 7 } : { cpu: 4, ramGb: 8 };
      const provider: Provider = {
        ...base,
        offers: {
          ...base.offers,
          macos: {
            sizes: [
              { cpu: 4, ramGb: 7 },
              { cpu: 6, ramGb: 14 },
            ],
            features: new Set(["desktop"]),
          },
        },
        get: (name) =>
          base
            .get(name)
            .pipe(Effect.map((info) => new SandboxInfo({ ...info, os, size }))),
        connect: (sandbox) =>
          Effect.map(base.connect(sandbox), (connection) => ({
            ...connection,
            info: new SandboxInfo({ ...connection.info, os, size }),
          })),
      };
      // Its own runtime dir and no HOME: create marks itself nowhere real,
      // and takes no logins lock in the developer's HOME.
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

const created = Effect.gen(function* () {
  yield* createSandbox({ os: "linux", provider: "fake" });
  const output = yield* CapturedOutput;
  const out = yield* Ref.get(output.out);
  yield* Ref.set(output.out, Chunk.empty());
  return Chunk.join(out, "").trim();
});

const stderr = Effect.gen(function* () {
  const output = yield* CapturedOutput;
  return Chunk.join(yield* Ref.get(output.err), "");
});

describe("exec out of memory", () => {
  afterEach(cleanupEnvs);

  it("a command killed for memory through a Keeper on the fake Provider exits 122 and names the next size", async () => {
    // Given: a fake Sandbox, its Keeper started by create
    const env = makeEnv();
    const id = await makeSandbox(env, "fake", ["--size", "4x8"]);
    // When: the command is killed for memory
    const result = await runCli(env, [
      "exec",
      id,
      "--",
      "sh",
      "-c",
      "echo 1 > ../memory-kills; exit 137",
    ]);
    // Then
    expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({
      exitCode: 122,
      stderr: "Sandbox ran out of memory (4x8). Try --size 8x16.\n",
    });
  });

  it.effect(
    "a command that exits 0 on a Mac stays a success when another process is killed",
    () =>
      Effect.gen(function* () {
        // Given
        const id = yield* created;
        // When: some other process is killed while the command runs
        yield* execInSandbox(id, ["sh", "-c", "echo 1 > ../memory-kills"]);
        // Then
        const output = yield* CliOutput;
        expect(yield* output.exitCode).toBe(0);
        expect(yield* stderr).not.toContain("ran out of memory");
      }).pipe(onFake()),
  );

  it.effect(
    "a command killed with SIGKILL on a Mac after a memory kill is out of memory",
    () =>
      Effect.gen(function* () {
        // Given
        const id = yield* created;
        // When
        // (ssh reports a SIGKILLed command as 137)
        yield* execInSandbox(id, [
          "sh",
          "-c",
          "echo 1 > ../memory-kills; exit 137",
        ]);
        // Then
        const output = yield* CliOutput;
        expect(yield* output.exitCode).toBe(122);
        expect(yield* stderr).toContain(
          "Sandbox ran out of memory (4x7). Try --size 6x14.",
        );
      }).pipe(onFake()),
  );

  it.effect(
    "a command that exits 0 on Linux after a new kill is out of memory",
    () =>
      Effect.gen(function* () {
        // Given
        const id = yield* created;
        // When: some other process is killed while the command runs
        yield* execInSandbox(id, ["sh", "-c", "echo 1 > ../memory-kills"]);
        // Then
        const output = yield* CliOutput;
        expect(yield* output.exitCode).toBe(122);
        expect(yield* stderr).toContain(
          "Sandbox ran out of memory (4x8). Try --size 8x16.",
        );
      }).pipe(onFake("linux")),
  );
});
