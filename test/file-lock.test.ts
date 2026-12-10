import { join } from "node:path";
import { FileSystem } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Deferred, Duration, Effect, Fiber, TestClock } from "effect";
import { describe, expect } from "vitest";
import { withFileLock } from "../src/file-lock.ts";
import { lockOfDeadProcess, scopedTempDir } from "./support/cli.ts";

describe("file-lock", () => {
  it.scoped("a lock is released when the locked effect fails", () =>
    Effect.gen(function* () {
      // Given
      const fs = yield* FileSystem.FileSystem;
      const lock = join(yield* scopedTempDir("proofbox-lock-"), "x.lock");
      const options = {
        dir: lock,
        wait: Duration.seconds(1),
        busy: () => "busy",
        failed: () => "failed",
      } as const;
      // When
      const error = yield* withFileLock(options)(Effect.fail("boom")).pipe(
        Effect.flip,
      );
      // Then
      expect(error).toBe("boom");
      expect(yield* fs.exists(lock)).toBe(false);
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("a lock is released when the locked effect is interrupted", () =>
    Effect.gen(function* () {
      // Given
      const fs = yield* FileSystem.FileSystem;
      const lock = join(yield* scopedTempDir("proofbox-lock-"), "x.lock");
      const options = {
        dir: lock,
        wait: Duration.seconds(1),
        busy: () => "busy",
        failed: () => "failed",
      } as const;
      const started = yield* Deferred.make<void>();
      // When
      const fiber = yield* Effect.fork(
        withFileLock(options)(
          Deferred.succeed(started, undefined).pipe(
            Effect.zipRight(Effect.never),
          ),
        ),
      );
      yield* Deferred.await(started);
      const held = yield* fs.exists(lock);
      yield* Fiber.interrupt(fiber);
      // Then
      expect(held).toBe(true);
      expect(yield* fs.exists(lock)).toBe(false);
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("a held lock fails with the busy error after the wait", () =>
    Effect.gen(function* () {
      // Given: a lock held for good
      const fs = yield* FileSystem.FileSystem;
      const lock = join(yield* scopedTempDir("proofbox-lock-"), "x.lock");
      yield* fs.makeDirectory(lock);
      const waiting = yield* Deferred.make<void>();
      // When: the take has lost once, and the wait is up
      const taking = yield* Effect.fork(
        withFileLock({
          dir: lock,
          wait: Duration.millis(300),
          busy: () => "busy",
          failed: () => "failed",
          onBusy: Deferred.succeed(waiting, undefined).pipe(Effect.asVoid),
        })(Effect.succeed(1)).pipe(Effect.flip),
      );
      yield* Deferred.await(waiting);
      yield* TestClock.adjust(Duration.seconds(1));
      const error = yield* Fiber.join(taking);
      // Then
      expect(error).toBe("busy");
      expect(yield* fs.exists(lock)).toBe(true);
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped(
    "a lock whose owner is gone waits while another taker reclaims it",
    () =>
      Effect.gen(function* () {
        // Given: a lock a killed proofbox left, and a reclaim guard another
        // taker holds right now
        const fs = yield* FileSystem.FileSystem;
        const lock = join(yield* scopedTempDir("proofbox-lock-"), "x.lock");
        lockOfDeadProcess(lock);
        yield* fs.makeDirectory(`${lock}.reclaim`);
        const waiting = yield* Deferred.make<void>();
        // When: the take has lost once, and the wait is up
        const taking = yield* Effect.fork(
          withFileLock({
            dir: lock,
            wait: Duration.millis(300),
            busy: () => "busy",
            failed: () => "failed",
            onBusy: Deferred.succeed(waiting, undefined).pipe(Effect.asVoid),
          })(Effect.void).pipe(Effect.flip),
        );
        yield* Deferred.await(waiting);
        yield* TestClock.adjust(Duration.seconds(1));
        const error = yield* Fiber.join(taking);
        // Then
        expect(error).toBe("busy");
      }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scopedLive("a reclaim guard a killed taker left is cleared", () =>
    Effect.gen(function* () {
      // Given: a lock a killed proofbox left, and a reclaim guard a minute
      // old
      const fs = yield* FileSystem.FileSystem;
      const lock = join(yield* scopedTempDir("proofbox-lock-"), "x.lock");
      lockOfDeadProcess(lock);
      const guard = `${lock}.reclaim`;
      yield* fs.makeDirectory(guard);
      const old = new Date(Date.now() - 60_000);
      yield* fs.utimes(guard, old, old);
      // When
      const ran = yield* withFileLock({
        dir: lock,
        wait: Duration.seconds(1),
        busy: () => "busy",
        failed: () => "failed",
      })(Effect.succeed("ran"));
      // Then
      expect({
        ran,
        held: yield* fs.exists(lock),
        guard: yield* fs.exists(guard),
      }).toEqual({ ran: "ran", held: false, guard: false });
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  for (const { name, takers } of [
    {
      name: "one lock effect run twice at once holds the lock one at a time",
      takers: <A, E, R>(locked: () => Effect.Effect<A, E, R>) => {
        const once = locked();
        return [once, once];
      },
    },
    {
      name: "two takers of one free lock hold it one at a time",
      takers: <A, E, R>(locked: () => Effect.Effect<A, E, R>) => [
        locked(),
        locked(),
      ],
    },
  ]) {
    it.scopedLive(name, () =>
      Effect.gen(function* () {
        // Given: a free lock, and work that counts who is inside at once
        // and stays inside until the other taker has lost a try
        const fs = yield* FileSystem.FileSystem;
        const lock = join(yield* scopedTempDir("proofbox-lock-"), "x.lock");
        const waiting = yield* Deferred.make<void>();
        let inside = 0;
        let most = 0;
        let ran = 0;
        const locked = () =>
          withFileLock({
            dir: lock,
            wait: Duration.seconds(5),
            busy: () => "busy",
            failed: () => "failed",
            onBusy: Deferred.succeed(waiting, undefined).pipe(Effect.asVoid),
          })(
            Effect.sync(() => {
              inside += 1;
              most = Math.max(most, inside);
            }).pipe(
              Effect.zipRight(Deferred.await(waiting)),
              Effect.zipRight(
                Effect.sync(() => {
                  inside -= 1;
                  ran += 1;
                }),
              ),
            ),
          );
        // When: two takers run at once
        yield* Effect.all(takers(locked), { concurrency: "unbounded" });
        // Then
        expect({ most, ran, held: yield* fs.exists(lock) }).toEqual({
          most: 1,
          ran: 2,
          held: false,
        });
      }).pipe(Effect.provide(NodeContext.layer)),
    );
  }

  it.scopedLive(
    "a busy lock inside a traced function waits for the holder",
    () =>
      Effect.gen(function* () {
        // Given: the lock is held, and the holder lets go once the taker
        // has lost a try
        const fs = yield* FileSystem.FileSystem;
        const lock = join(yield* scopedTempDir("proofbox-lock-"), "x.lock");
        yield* fs.makeDirectory(lock);
        const waiting = yield* Deferred.make<void>();
        const options = {
          dir: lock,
          wait: Duration.seconds(5),
          busy: () => new Error("busy"),
          failed: () => new Error("failed"),
          onBusy: Deferred.succeed(waiting, undefined).pipe(Effect.asVoid),
        };
        yield* Effect.fork(
          Deferred.await(waiting).pipe(
            Effect.zipRight(fs.remove(lock, { recursive: true })),
          ),
        );
        const locked = Effect.fn("test.locked")(function* () {
          return yield* withFileLock(options)(Effect.succeed("ran"));
        });
        // When
        const result = yield* locked();
        // Then
        expect(result).toBe("ran");
        expect(yield* fs.exists(lock)).toBe(false);
      }).pipe(Effect.provide(NodeContext.layer)),
  );
});
