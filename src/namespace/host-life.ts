// A Namespace host's own life: the Max life cap and the local Deadline
// record its expire timer reads, the pushes to its lifetime, and the timer
// itself (ADR 0027).
import { FileSystem } from "@effect/platform";
import type { PlatformError } from "@effect/platform/Error";
import { Clock, Duration, Effect, Option, Schedule } from "effect";
import {
  deadlineSeconds,
  deadlineText,
  firstDeadline,
  parseDeadline,
} from "../deadline.ts";
import { type ProviderError, SandboxGoneError } from "../errors.ts";
import { hostFiles } from "../host-files.ts";
import type { SandboxRef } from "../provider.ts";
import type { NamespaceApi } from "./namespace-api.ts";

// Why: see docs/adr/0027-expire-destroys-at-the-recorded-deadline.md
const SLACK_SECONDS = 15;

export interface HostLife {
  // Writes the Max life cap, then the first Deadline record.
  readonly start: (
    ref: SandboxRef,
    times: { readonly maxLifeAt: Date; readonly deadline: Date },
  ) => Effect.Effect<void, ProviderError | PlatformError>;
  // Records the Sandbox's Deadline, the instant the expire timer destroys
  // the host at. A failed write is ignored.
  readonly record: (ref: SandboxRef, deadline: Date) => Effect.Effect<void>;
  // Pushes the host's own lifetime to `life` from now, never past the Max
  // life; the caller does not wait on it.
  readonly push: (
    ref: SandboxRef,
    life: Duration.Duration,
  ) => Effect.Effect<void>;
  // Keeps the host's own Deadline, and its record, ahead of a create's prep
  // until the Max life. It never ends.
  readonly keepAlive: (
    ref: SandboxRef,
    times: { readonly idle: Duration.Duration; readonly maxLifeAt: Date },
  ) => Effect.Effect<void>;
  // Destroys the host at the recorded Deadline plus the slack, or at the
  // Max life when that comes first; ends with no destroy once the Max life
  // file is gone.
  readonly expire: (
    ref: SandboxRef,
    maxLifeAt: Date,
  ) => Effect.Effect<void, ProviderError>;
}

export const makeHostLife = (deps: {
  readonly api: NamespaceApi;
  readonly fs: FileSystem.FileSystem;
}): HostLife => {
  const { api, fs } = deps;
  const filesOf = (ref: SandboxRef) =>
    hostFiles({ prefix: "ns", region: ref.region, name: ref.name }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
    );

  const start = Effect.fn("HostLife.start")(function* (
    ref: SandboxRef,
    times: { readonly maxLifeAt: Date; readonly deadline: Date },
  ) {
    const files = yield* filesOf(ref);
    yield* fs.writeFileString(
      files.maxLife,
      String(deadlineSeconds(times.maxLifeAt)),
      { mode: 0o600 },
    );
    yield* fs.writeFileString(files.deadline, deadlineText(times.deadline), {
      mode: 0o600,
    });
  });

  const record = Effect.fn("HostLife.record")(function* (
    ref: SandboxRef,
    deadline: Date,
  ) {
    const files = yield* filesOf(ref);
    yield* fs.writeFileString(files.deadline, deadlineText(deadline), {
      mode: 0o600,
    });
  }, Effect.ignore);

  // It retries until the host takes the push or `life` passes. Each try
  // reads the Max life cap again and works out the time left, so a late
  // retry never pushes the host past Max life. A missing or unreadable cap
  // means the create did not finish (or the Sandbox is being deleted): it
  // skips the push rather than run with no cap.
  const push = Effect.fn("HostLife.push")(function* (
    ref: SandboxRef,
    life: Duration.Duration,
  ) {
    const capFile = (yield* filesOf(ref)).maxLife;
    yield* Effect.gen(function* () {
      const cap = yield* fs.readFileString(capFile).pipe(
        Effect.map((text) => Number(text.trim())),
        Effect.orElseSucceed(() => Number.NaN),
      );
      if (!Number.isFinite(cap)) return;
      const left = Math.floor(cap - (yield* Clock.currentTimeMillis) / 1000);
      if (left <= 0) return;
      yield* api.extend(
        ref.region ?? "",
        ref.name,
        Math.min(Duration.toSeconds(life), left),
      );
    }).pipe(
      Effect.retry(
        Schedule.spaced(Duration.seconds(15)).pipe(
          Schedule.upTo(life),
          Schedule.whileInput((error) => !(error instanceof SandboxGoneError)),
        ),
      ),
    );
  }, Effect.ignore);

  const keepAlive = Effect.fn("HostLife.keepAlive")(function* (
    ref: SandboxRef,
    times: { readonly idle: Duration.Duration; readonly maxLifeAt: Date },
  ) {
    yield* Effect.repeat(
      Effect.gen(function* () {
        const now = new Date(yield* Clock.currentTimeMillis);
        if (now < times.maxLifeAt) {
          const pushed = firstDeadline({
            now,
            idle: times.idle,
            maxLifeAt: times.maxLifeAt,
          });
          yield* record(ref, pushed);
          yield* api
            .extend(
              ref.region ?? "",
              ref.name,
              Math.ceil((pushed.getTime() - now.getTime()) / 1000),
            )
            .pipe(Effect.ignore);
        }
      }),
      Schedule.spaced(Duration.seconds(15)),
    );
  });

  const expire = Effect.fn("HostLife.expire")(function* (
    ref: SandboxRef,
    maxLifeAt: Date,
  ) {
    const files = yield* filesOf(ref);
    const at = maxLifeAt.getTime() / 1000;
    const epoch = (file: string) =>
      fs.readFileString(file).pipe(
        Effect.map((text) =>
          Option.match(parseDeadline(text), {
            onNone: () => Number.NaN,
            onSome: (deadline) => deadlineSeconds(deadline),
          }),
        ),
        Effect.orElseSucceed(() => Number.NaN),
      );
    const exists = fs
      .exists(files.maxLife)
      .pipe(Effect.orElseSucceed(() => false));
    // Sleep until the earlier of the recorded Sandbox Deadline (with a
    // short slack for the container's own watchdog) and the Max life,
    // waking each minute to exit early when the Sandbox was deleted: its
    // cap file is gone, so the timer is no longer needed.
    yield* Effect.iterate(true, {
      while: (waiting) => waiting,
      body: () =>
        Effect.gen(function* () {
          if (!(yield* exists)) return false;
          const deadline = yield* epoch(files.deadline);
          const destroyAt = Math.min(
            Number.isFinite(deadline)
              ? deadline + SLACK_SECONDS
              : Number.POSITIVE_INFINITY,
            at,
          );
          const left = Math.floor(
            destroyAt - (yield* Clock.currentTimeMillis) / 1000,
          );
          if (left > 0) {
            yield* Effect.sleep(Duration.seconds(Math.min(left, 60)));
            return true;
          }
          // A failed destroy at the Deadline must not leave the host
          // running: keep retrying until the host is gone (or the
          // request is hopeless for long enough that the host's own
          // Deadline is the backstop).
          yield* api.destroy(ref.region ?? "", ref.name).pipe(
            Effect.retry(
              Schedule.spaced(Duration.seconds(15)).pipe(
                Schedule.upTo(Duration.minutes(30)),
                Schedule.whileInput(
                  (error) => !(error instanceof SandboxGoneError),
                ),
              ),
            ),
            Effect.ignore,
          );
          return false;
        }),
    });
  });

  return { start, record, push, keepAlive, expire };
};
