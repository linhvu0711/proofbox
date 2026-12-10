import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NodeContext } from "@effect/platform-node";
import { it as effectIt } from "@effect/vitest";
import {
  Chunk,
  ConfigProvider,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Ref,
  Stream,
  TestClock,
} from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { CliOutput } from "../src/cli-output.ts";
import { execInSandbox } from "../src/commands/exec.ts";
import type { ExecEvent, Provider } from "../src/provider.ts";
import {
  cleanupEnvs,
  keeperCannotStart,
  makeEnv,
  makeSandbox,
  runCli,
} from "./support/cli.ts";
import { withCall } from "./support/connection.ts";
import { startKeeper } from "./support/keeper.ts";
import { CapturedOutput } from "./support/output.ts";
import { fakeSandbox } from "./support/providers.ts";

describe("exec", () => {
  afterEach(cleanupEnvs);

  it("an exec with no Keeper warns once and still runs the command", async () => {
    // Given: a Sandbox whose Keeper cannot start
    const env = makeEnv();
    const set = keeperCannotStart;
    const id = await makeSandbox(env, "fake", [], { set });
    // When
    const result = await runCli(env, ["exec", id, "--", "echo", "x"], { set });
    // Then
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("x\n");
    expect(result.stderr).toBe(
      "proofbox: Keeper did not start; running without it\n",
    );
  });

  for (const { name, set } of [
    { name: "exec passes stdout, stderr, and exit code unchanged", set: {} },
    {
      name: "exec output passes through unchanged with FORCE_COLOR=1",
      set: { FORCE_COLOR: "1" },
    },
  ]) {
    it(name, async () => {
      // Given: a created Sandbox id
      const env = makeEnv();
      const id = await makeSandbox(env, "fake");
      // When
      const result = await runCli(
        env,
        [
          "exec",
          id,
          "--",
          "sh",
          "-c",
          "printf 'a\\nb'; printf err >&2; exit 3",
        ],
        { set },
      );
      // Then
      expect(result.stdout).toBe("a\nb");
      expect(result.stderr).toBe("err");
      expect(result.exitCode).toBe(3);
    });
  }

  it("exec keeps each arg whole, even --help", async () => {
    // Given: a created Sandbox id
    const env = makeEnv();
    const id = await makeSandbox(env, "fake");
    // When
    const result = await runCli(env, [
      "exec",
      id,
      "--",
      "printf",
      "%s|",
      "a b",
      "it's",
      "--help",
    ]);
    // Then
    expect(result.stdout).toBe("a b|it's|--help|");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("exec runs in the Sandbox folder", async () => {
    // Given: a created Sandbox id
    const env = makeEnv();
    const id = await makeSandbox(env, "fake");
    const name = id.replace("fake:", "");
    // When
    const result = await runCli(env, [
      "exec",
      id,
      "--",
      "sh",
      "-c",
      "echo hi > f.txt",
    ]);
    // Then
    expect(result.exitCode).toBe(0);
    expect(readFileSync(join(env.root, name, "home", "f.txt"), "utf8")).toBe(
      "hi\n",
    );
  });

  effectIt.scoped("exec has no time limit", () => {
    const env = makeEnv();
    return Effect.gen(function* () {
      // Given: a Sandbox whose command runs until the test lets it end,
      // then prints done and exits 0
      const { fake, info } = yield* fakeSandbox(
        env.root,
        Duration.minutes(15),
        Duration.hours(3),
      );
      const started = yield* Deferred.make<void>();
      const end = yield* Deferred.make<void>();
      const events: ReadonlyArray<ExecEvent> = [
        { _tag: "Stdout", bytes: new TextEncoder().encode("done\n") },
        { _tag: "Exit", code: 0 },
      ];
      const held: Provider = {
        ...fake,
        connect: (ref) =>
          Effect.map(fake.connect(ref), (connection) =>
            withCall(connection, () =>
              Stream.fromEffect(
                Deferred.succeed(started, undefined).pipe(
                  Effect.zipRight(Deferred.await(end)),
                ),
              ).pipe(Stream.drain, Stream.concat(Stream.fromIterable(events))),
            ),
          ),
      };
      const id = `fake:${info.name}`;
      const layers = yield* startKeeper(id, held);
      // When: the command runs for 10 minutes, past the 120 s answer wait
      const caller = yield* Effect.fork(
        execInSandbox(id, ["sh"]).pipe(
          Effect.zipRight(CapturedOutput),
          Effect.flatMap((output) => Ref.get(output.out)),
          Effect.zip(Effect.flatMap(CliOutput, (output) => output.exitCode)),
          Effect.provide(layers),
        ),
      );
      yield* Deferred.await(started);
      yield* TestClock.adjust(Duration.minutes(10));
      yield* Deferred.succeed(end, undefined);
      const [out, exitCode] = yield* Fiber.join(caller);
      // Then
      expect({ stdout: Chunk.join(out, ""), exitCode }).toEqual({
        stdout: "done\n",
        exitCode: 0,
      });
    }).pipe(
      Effect.provide(NodeContext.layer),
      Effect.withConfigProvider(
        ConfigProvider.fromMap(
          new Map([["PROOFBOX_RUNTIME_DIR", env.runtime]]),
        ),
      ),
    );
  });
});
