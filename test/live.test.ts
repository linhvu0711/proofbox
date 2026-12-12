import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it as effectIt } from "@effect/vitest";
import {
  Chunk,
  Clock,
  Duration,
  Effect,
  Fiber,
  Ref,
  Stream,
  TestClock,
} from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { openLive } from "../src/commands/live.ts";
import { makeFakeProvider } from "../src/fake/fake-provider.ts";
import { liveViewOn, type Provider } from "../src/provider.ts";
import {
  cleanupEnvs,
  makeEnv,
  makeSandbox,
  runCli,
  scopedTempDir,
  trackTempDir,
} from "./support/cli.ts";
import { testLayers } from "./support/layers.ts";
import { nodeFs } from "./support/node-fs.ts";
import { CapturedOutput } from "./support/output.ts";

// A fake Provider that offers a Live view on Linux. Only Namespace has a
// real one, so `openLive` is tested here with this stub. `setup` runs
// before the view opens.
const withLiveView = (
  root: string,
  setup: Effect.Effect<void> = Effect.void,
): Provider => {
  const base = makeFakeProvider({ fs: nodeFs, root, watch: "none" });
  const linux = base.offers.linux;
  if (linux === undefined) {
    throw new Error("the fake Provider offers no linux");
  }
  return {
    ...base,
    offers: {
      ...base.offers,
      linux: { ...linux, features: new Set([...linux.features, "live-view"]) },
    },
    liveView: () =>
      setup.pipe(
        Effect.as({
          address: "127.0.0.1:5901",
          password: "pw1234",
          gone: Effect.never,
        }),
      ),
  };
};

// Opens the Live view, waits for its stdout, then interrupts it as Ctrl-C
// does, and gives back what it printed.
const liveOutput = (
  provider: Provider,
  json: boolean,
  idle: Duration.Duration = Duration.minutes(5),
) =>
  Effect.gen(function* () {
    const info = yield* provider.create({
      os: "linux",
      idle,
      maxLife: Duration.hours(1),
    });
    const output = yield* CapturedOutput;
    const fiber = yield* Effect.fork(openLive(`fake:${info.name}`, { json }));
    yield* output.out.changes.pipe(
      Stream.takeUntil((chunks) => Chunk.size(chunks) > 0),
      Stream.runDrain,
    );
    yield* Fiber.interrupt(fiber);
    return Chunk.join(yield* Ref.get(output.out), "");
  }).pipe(Effect.provide(testLayers(provider)));

describe("live", () => {
  afterEach(cleanupEnvs);

  it("liveViewOn gives the Live view only on an OS that offers one", () => {
    // Given: the plain fake, the stub above, and a Live view with no offer
    const root = mkdtempSync(join(tmpdir(), "proofbox-fake-"));
    trackTempDir(root);
    const plain = makeFakeProvider({ fs: nodeFs, root, watch: "none" });
    const live = withLiveView(root);
    const unoffered = { ...live, offers: plain.offers };
    // Then
    expect({
      plain: liveViewOn(plain, "linux"),
      live: liveViewOn(live, "linux") === live.liveView,
      otherOs: liveViewOn(live, "macos"),
      unoffered: liveViewOn(unoffered, "linux"),
    }).toEqual({
      plain: undefined,
      live: true,
      otherOs: undefined,
      unoffered: undefined,
    });
  });

  it("live on a Provider with no Live view is refused", async () => {
    // Given: a fake Sandbox — fake offers no Live view
    const env = makeEnv();
    const id = await makeSandbox(env, "fake");
    // When
    const result = await runCli(env, ["live", id]);
    // Then
    expect(result.stderr).toBe(
      "Provider fake lacks the Capability live-view; no Live view was opened\n",
    );
    expect(result.exitCode).toBe(125);
  });

  effectIt.scopedLive(
    "live --json prints the address and password as one JSON line and stays open",
    () =>
      // Given: the stub Live view above
      Effect.flatMap(scopedTempDir("proofbox-fake-"), (root) =>
        Effect.gen(function* () {
          // When
          const stdout = yield* liveOutput(withLiveView(root), true);
          // Then
          expect(stdout).toBe(
            '{"address":"127.0.0.1:5901","password":"pw1234"}\n',
          );
        }),
      ),
  );

  effectIt.scopedLive(
    "live without --json prints the address, then password",
    () =>
      // Given: the stub Live view above
      Effect.flatMap(scopedTempDir("proofbox-fake-"), (root) =>
        Effect.gen(function* () {
          // When
          const stdout = yield* liveOutput(withLiveView(root), false);
          // Then
          expect(stdout).toBe("127.0.0.1:5901\npassword pw1234\n");
        }),
      ),
  );

  effectIt.scoped("live pushes the Deadline again once its setup ends", () =>
    // Given: a 15 s idle time and a Live view whose setup takes 11 s on the
    // test clock, on a fake that keeps the time of each Deadline push
    Effect.flatMap(scopedTempDir("proofbox-fake-"), (root) =>
      Effect.gen(function* () {
        const pushes = yield* Ref.make<ReadonlyArray<number>>([]);
        const live = withLiveView(root, TestClock.adjust(Duration.seconds(11)));
        const provider: Provider = {
          ...live,
          extend: (sandbox, deadline) =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((millis) =>
                Ref.update(pushes, (all) => [...all, millis]),
              ),
              Effect.zipRight(live.extend(sandbox, deadline)),
            ),
        };
        // When: the view prints its address
        yield* liveOutput(provider, false, Duration.seconds(15));
        // Then: one push before setup, one when it ends
        expect(yield* Ref.get(pushes)).toEqual([0, 11_000]);
      }),
    ),
  );
});
