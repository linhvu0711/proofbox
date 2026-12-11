import { FileSystem } from "@effect/platform";
import { Config, Duration, Effect, Exit, Schedule, Stream } from "effect";
import { parseSpan } from "./deadline.ts";
import {
  ActCutOffError,
  AnswerTimeoutError,
  causeText,
  LinkDroppedError,
  MissingCapabilityError,
  NoAnswerError,
  OutFileError,
  OutsideScreenError,
  ProviderError,
  platformReason,
} from "./errors.ts";
import { formatElapsed } from "./format-time.ts";
import {
  type AnswerLimit,
  KeeperClient,
  type KeeperExecOptions,
} from "./keeper/keeper-client.ts";
import { keeperPathsOf } from "./keeper/paths.ts";
import { Progress } from "./progress.ts";
import { type Feature, lacksFeature, type Os, Providers } from "./provider.ts";
import { type ResolvedSandboxId, resolveSandboxId } from "./sandbox-id.ts";

// A helper in the Sandbox, the feature it serves, and its path per OS.
export interface HelperTable {
  readonly feature: Feature;
  readonly paths: Partial<Record<Os, string>>;
}

// Both helpers answer a point outside the screen with exit 3 and the screen
// size, "W H", on stdout; the error names the first point outside it.
export const outsideScreen = (
  stdout: Buffer,
  points: ReadonlyArray<readonly [number, number]>,
) => {
  const [width, height] = stdout.toString("utf8").trim().split(" ").map(Number);
  const [x, y] = points.find(
    ([px, py]) =>
      width !== undefined &&
      height !== undefined &&
      (px < 0 || py < 0 || px >= width || py >= height),
  ) ??
    points[0] ?? [0, 0];
  return new OutsideScreenError({
    x,
    y,
    width: width ?? 0,
    height: height ?? 0,
  });
};

const resolveHelper = Effect.fn("helper.resolveHelper")(function* (
  rawId: string,
  table: HelperTable,
  outcome: string,
) {
  const providers = yield* Providers;
  const id = yield* resolveSandboxId(rawId, providers);
  const provider = id.provider;
  const hasDesktop = Object.values(provider.offers).some((offer) =>
    offer.features.has("desktop"),
  );
  if (!hasDesktop) {
    return yield* new MissingCapabilityError({
      provider: provider.name,
      capability: "desktop",
      outcome,
    });
  }
  // The warm Keeper answers from what it read at connect, and pushes the
  // Deadline in the helper's own call (ADR 0015).
  const info = yield* (yield* KeeperClient).info(rawId);
  const features = provider.offers[info.os]?.features;
  if (features === undefined || !features.has("desktop")) {
    return yield* lacksFeature(provider, info.os, "desktop", outcome);
  }
  if (!features.has(table.feature)) {
    return yield* lacksFeature(provider, info.os, table.feature, outcome);
  }
  const helper = table.paths[info.os];
  if (helper === undefined) {
    return yield* lacksFeature(provider, info.os, table.feature, outcome);
  }
  return { provider, info, helper, id };
});

// How long a helper call waits for its answer, and what it does when none
// comes (ADR 0019). A Read only reads, so it tries once more. An Act
// changes something, so it never tries again; `extra` is its own pace or
// Recording time on top of the wait. A Download waits for new bytes, not
// for the whole file, and tries once more from the start.
export type HelperLimit =
  | { readonly _tag: "Read"; readonly name: string }
  | {
      readonly _tag: "Act";
      readonly name: string;
      readonly extra: Duration.Duration;
    }
  | { readonly _tag: "Download"; readonly name: string };

// A Sandbox that never ends its answer gets this long; tests make it short.
const answerWaitText = Config.string("PROOFBOX_ANSWER_WAIT").pipe(
  Config.withDefault("120s"),
);

// Runs `attempt` under the limit, tries a Read or a Download once more,
// and turns a last AnswerTimeoutError into the Caller's NoAnswerError.
const withHelperLimit = Effect.fn("helper.withHelperLimit")(function* <A, E, R>(
  rawId: string,
  id: ResolvedSandboxId,
  limit: HelperLimit,
  attempt: (answer: AnswerLimit) => Effect.Effect<A, E | AnswerTimeoutError, R>,
) {
  const wait = yield* parseSpan(
    "PROOFBOX_ANSWER_WAIT",
    yield* answerWaitText.pipe(
      Effect.mapError(
        (error) =>
          new ProviderError({
            provider: id.provider.name,
            reason: causeText(error),
          }),
      ),
    ),
  );
  const paths = yield* keeperPathsOf(id);
  const noAnswer = (kind: NoAnswerError["kind"], after: Duration.Duration) =>
    new NoAnswerError({
      id: rawId,
      call: limit.name,
      wait: formatElapsed(after),
      kind,
      log: paths.log,
    });
  switch (limit._tag) {
    case "Act": {
      const whole = Duration.sum(wait, limit.extra);
      return yield* attempt({ whole }).pipe(
        Effect.catchTag("AnswerTimeoutError", () =>
          Effect.fail(noAnswer("act", whole)),
        ),
        // `E` is open here, so `catchTag` cannot narrow it.
        Effect.catchIf(
          (error) => error instanceof LinkDroppedError,
          () =>
            Effect.fail(
              new ActCutOffError({
                id: rawId,
                call: limit.name,
                log: paths.log,
              }),
            ),
        ),
      );
    }
    case "Read":
    case "Download": {
      const answer: AnswerLimit =
        limit._tag === "Read" ? { whole: wait } : { idle: wait };
      const progress = yield* Progress;
      const again =
        limit._tag === "Read"
          ? `the ${limit.name} did not answer in ${formatElapsed(wait)}; trying once more`
          : `the ${limit.name} sent no bytes for ${formatElapsed(wait)}; trying once more`;
      return yield* attempt(answer).pipe(
        Effect.retry({
          while: (error) => error instanceof AnswerTimeoutError,
          // tapOutput also runs on the step that gives up, so only the
          // first step warns.
          schedule: Schedule.recurs(1).pipe(
            Schedule.tapOutput((tries) =>
              tries === 0 ? progress.warn(again) : Effect.void,
            ),
          ),
        }),
        Effect.catchTag("AnswerTimeoutError", () =>
          Effect.fail(
            noAnswer(limit._tag === "Read" ? "read" : "download", wait),
          ),
        ),
      );
    }
  }
});

export const runHelper = Effect.fn("helper.runHelper")(function* (
  rawId: string,
  table: HelperTable,
  argv: ReadonlyArray<string>,
  options: {
    readonly outcome: string;
    readonly stdin?: KeeperExecOptions["stdin"];
    readonly limit: HelperLimit;
  },
) {
  const resolved = yield* resolveHelper(rawId, table, options.outcome);
  const { provider, info, helper } = resolved;
  const keeper = yield* KeeperClient;
  const collected = yield* withHelperLimit(
    rawId,
    resolved.id,
    options.limit,
    (limit) =>
      Effect.gen(function* () {
        const events = yield* keeper.exec(
          rawId,
          [helper, ...argv],
          options.stdin === undefined
            ? { limit }
            : { stdin: options.stdin, limit },
        );
        const start: {
          readonly stdout: Array<Uint8Array>;
          readonly stderr: Array<Uint8Array>;
          readonly code: number | undefined;
        } = { stdout: [], stderr: [], code: undefined };
        return yield* events.pipe(
          Stream.runFold(start, (acc, event) => {
            switch (event._tag) {
              case "Stdout":
                acc.stdout.push(event.bytes);
                return acc;
              case "Stderr":
                acc.stderr.push(event.bytes);
                return acc;
              case "Exit":
                return { ...acc, code: event.code };
            }
          }),
        );
      }),
  );
  return {
    provider: provider.name,
    os: info.os,
    code: collected.code,
    stdout: Buffer.concat(collected.stdout),
    stderr: Buffer.concat(collected.stderr).toString("utf8").trim(),
  };
});

export const fetchHelper = Effect.fn("helper.fetchHelper")(function* (
  rawId: string,
  table: HelperTable,
  remote: string,
  dest: string,
  // `name`: what the Caller reads in a stall message, as "Proof video".
  options: { readonly outcome: string; readonly name: string },
) {
  const resolved = yield* resolveHelper(rawId, table, options.outcome);
  const { provider, helper } = resolved;
  const keeper = yield* KeeperClient;
  const fs = yield* FileSystem.FileSystem;
  // One try writes `<dest>.part` from the start and removes it unless the
  // download ended whole, so a second try never sees the first one's bytes.
  const attempt = (limit: AnswerLimit) =>
    Effect.gen(function* () {
      const events = yield* keeper.exec(rawId, [helper, "fetch", remote], {
        limit,
      });
      const part = `${dest}.part`;
      const stderr: Uint8Array[] = [];
      let code: number | undefined;
      const outError = (error: Parameters<typeof platformReason>[0]) =>
        new OutFileError({ path: dest, reason: platformReason(error) });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fs
            .open(part, { flag: "w" })
            .pipe(Effect.mapError((error) => outError(error)));
          yield* events.pipe(
            Stream.runForEach((event) => {
              if (event._tag === "Stdout") {
                return file
                  .writeAll(event.bytes)
                  .pipe(Effect.mapError((error) => outError(error)));
              }
              if (event._tag === "Stderr") {
                stderr.push(event.bytes);
              } else {
                code = event.code;
              }
              return Effect.void;
            }),
          );
        }),
      );
      if (code === 0) {
        yield* fs
          .rename(part, dest)
          .pipe(Effect.mapError((error) => outError(error)));
      }
      return {
        provider: provider.name,
        code,
        stderr: Buffer.concat(stderr).toString("utf8").trim(),
      };
    }).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) && exit.value.code === 0
          ? Effect.void
          : fs.remove(`${dest}.part`, { force: true }).pipe(Effect.ignore),
      ),
    );
  return yield* withHelperLimit(
    rawId,
    resolved.id,
    { _tag: "Download", name: options.name },
    attempt,
  );
});
