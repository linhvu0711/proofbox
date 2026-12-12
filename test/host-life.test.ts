import { it } from "@effect/vitest";
import { Clock, Deferred, Duration, Effect, Fiber, TestClock } from "effect";
import { describe, expect } from "vitest";
import { hostFiles } from "../src/host-files.ts";
import { makeHostLife } from "../src/namespace/host-life.ts";
import { inRuntime } from "./support/fake-ssh.ts";
import {
  callLines,
  fakeNamespaceApi,
  hostAnswers,
} from "./support/namespace-api.ts";
import { nodeFs } from "./support/node-fs.ts";

const ref = { name: "abc123def4567", region: "us" };

// Host Life on the fake Namespace API, whose destroy notes the clock it
// lands at in `destroyedAt`.
const timedLife = Effect.gen(function* () {
  const destroyedAt = yield* Deferred.make<number>();
  const { api } = yield* fakeNamespaceApi({
    answers: {
      destroy: () =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) => Deferred.succeed(destroyedAt, now)),
          Effect.asVoid,
        ),
    },
  });
  return { life: makeHostLife({ api, fs: nodeFs }), destroyedAt };
});

describe("Host life", () => {
  it.effect("expire destroys the host 15 s after the recorded Deadline", () =>
    inRuntime(() =>
      Effect.gen(function* () {
        // Given: a Deadline at 100 s and a Max life at one hour
        const { life, destroyedAt } = yield* timedLife;
        yield* life.start(ref, {
          maxLifeAt: new Date(3_600_000),
          deadline: new Date(100_000),
        });
        // When
        const expiring = yield* Effect.fork(
          life.expire(ref, new Date(3_600_000)),
        );
        yield* TestClock.adjust(Duration.seconds(114));
        yield* TestClock.adjust(Duration.seconds(1));
        yield* Fiber.join(expiring);
        // Then
        expect(yield* Deferred.await(destroyedAt)).toBe(115_000);
      }),
    ),
  );

  it.effect("expire reads a Deadline pushed while it waits", () =>
    inRuntime(() =>
      Effect.gen(function* () {
        // Given: a Deadline at 100 s and a Max life at one hour
        const { life, destroyedAt } = yield* timedLife;
        yield* life.start(ref, {
          maxLifeAt: new Date(3_600_000),
          deadline: new Date(100_000),
        });
        // When: the Deadline moves to 300 s at 60 s
        const expiring = yield* Effect.fork(
          life.expire(ref, new Date(3_600_000)),
        );
        yield* TestClock.adjust(Duration.seconds(60));
        yield* life.record(ref, new Date(300_000));
        yield* TestClock.adjust(Duration.seconds(254));
        yield* TestClock.adjust(Duration.seconds(1));
        yield* Fiber.join(expiring);
        // Then
        expect(yield* Deferred.await(destroyedAt)).toBe(315_000);
      }),
    ),
  );

  it.effect("expire ends with no destroy when the Max life file is gone", () =>
    inRuntime(() =>
      Effect.gen(function* () {
        // Given: a stored host whose Max life file was then removed
        const { api, calls } = yield* fakeNamespaceApi({
          answers: hostAnswers,
        });
        const life = makeHostLife({ api, fs: nodeFs });
        yield* life.start(ref, {
          maxLifeAt: new Date(3_600_000),
          deadline: new Date(100_000),
        });
        yield* nodeFs.remove(
          (yield* hostFiles({
            prefix: "ns",
            region: "us",
            name: "abc123def4567",
          })).maxLife,
        );
        // When
        const expiring = yield* Effect.fork(
          life.expire(ref, new Date(3_600_000)),
        );
        yield* TestClock.adjust(Duration.seconds(120));
        yield* Fiber.join(expiring);
        // Then
        expect(yield* callLines(calls)).toEqual([]);
      }),
    ),
  );

  it.effect(
    "expire destroys the host at the Max life when the Deadline is later",
    () =>
      inRuntime(() =>
        Effect.gen(function* () {
          // Given: a Max life at 600 s and a Deadline at 5000 s
          const { life, destroyedAt } = yield* timedLife;
          yield* life.start(ref, {
            maxLifeAt: new Date(600_000),
            deadline: new Date(5_000_000),
          });
          // When
          const expiring = yield* Effect.fork(
            life.expire(ref, new Date(600_000)),
          );
          yield* TestClock.adjust(Duration.seconds(599));
          yield* TestClock.adjust(Duration.seconds(1));
          yield* Fiber.join(expiring);
          // Then
          expect(yield* Deferred.await(destroyedAt)).toBe(600_000);
        }),
      ),
  );
});
