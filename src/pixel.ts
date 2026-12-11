import { FileSystem } from "@effect/platform";
import { Duration, Effect } from "effect";
import { PACE_SPAN, parseSpan } from "./deadline.ts";
import { OutFileError, ProviderError, platformReason } from "./errors.ts";
import {
  type HelperLimit,
  type HelperTable,
  outsideScreen,
  runHelper,
} from "./helper.ts";
import { runRecording } from "./recording-helper.ts";
import { checkMarkLabel, reportMark } from "./step-mark.ts";

const PIXEL_HELPER: HelperTable = {
  feature: "desktop",
  paths: { linux: "/opt/proofbox/pixel", macos: "/opt/proofbox/pixel" },
};

export const PACE_HUMAN = {
  glideMs: 400,
  letterMs: 100,
  typeMaxMs: 10000,
  settleMs: 700,
};

export const PACE_FAST = {
  glideMs: 0,
  letterMs: 12,
  typeMaxMs: 3000,
  settleMs: 0,
};

export interface Pace {
  readonly glideMs: number;
  readonly letterMs: number;
  readonly typeMaxMs: number;
  readonly settleMs: number;
}

export const resolvePace = Effect.fn("pixel.resolvePace")(function* (
  options: {
    readonly pace: "human" | "fast";
    readonly glide?: string | undefined;
    readonly letter?: string | undefined;
    readonly typeMax?: string | undefined;
    readonly settle?: string | undefined;
  },
  textLength = 0,
) {
  const preset = options.pace === "human" ? PACE_HUMAN : PACE_FAST;
  const glideMs =
    options.glide === undefined
      ? preset.glideMs
      : Duration.toMillis(yield* parseSpan("glide", options.glide, PACE_SPAN));
  const letterMs =
    options.letter === undefined
      ? preset.letterMs
      : Duration.toMillis(
          yield* parseSpan("letter", options.letter, PACE_SPAN),
        );
  const typeMaxMs =
    options.typeMax === undefined
      ? preset.typeMaxMs
      : Duration.toMillis(
          yield* parseSpan("type-max", options.typeMax, PACE_SPAN),
        );
  const settleMs =
    options.settle === undefined
      ? preset.settleMs
      : Duration.toMillis(
          yield* parseSpan("settle", options.settle, PACE_SPAN),
        );
  return {
    glideMs,
    letterMs:
      textLength > 0
        ? Math.min(letterMs, Math.floor(typeMaxMs / textLength))
        : letterMs,
    typeMaxMs,
    settleMs,
  };
});

export const writeOut = Effect.fn("pixel.writeOut")(function* (
  path: string,
  bytes: Uint8Array,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs
    .writeFile(path, bytes)
    .pipe(
      Effect.mapError(
        (error) => new OutFileError({ path, reason: platformReason(error) }),
      ),
    );
});

export const runPixel = Effect.fn("pixel.runPixel")(function* (
  rawId: string,
  helperArgv: ReadonlyArray<string>,
  options: {
    readonly points?: ReadonlyArray<readonly [number, number]> | undefined;
    readonly limit: HelperLimit;
  },
) {
  const collected = yield* runHelper(rawId, PIXEL_HELPER, helperArgv, {
    outcome: "no action was taken",
    limit: options.limit,
  });
  if (collected.code === 3) {
    return yield* outsideScreen(collected.stdout, options.points ?? []);
  }
  if (collected.code !== 0) {
    return yield* new ProviderError({
      provider: collected.provider,
      reason: `input helper failed: ${collected.stderr}`,
    });
  }
  return collected.stdout;
});

// A Pixel action: the Pace, the screenshot flag, and the time limit are the
// same for each; the action gives its own argv and the time it takes.
export const runAction = Effect.fn("pixel.runAction")(function* (
  options: {
    readonly id: string;
    readonly screenshot?: string | undefined;
    readonly pace: "human" | "fast";
    readonly glide?: string | undefined;
    readonly letter?: string | undefined;
    readonly typeMax?: string | undefined;
    readonly settle?: string | undefined;
    readonly mark?: string | undefined;
  },
  action: {
    readonly name: string;
    readonly textLength?: number | undefined;
    readonly points?: ReadonlyArray<readonly [number, number]> | undefined;
    readonly args: (pace: Pace, shot: "0" | "1") => ReadonlyArray<string>;
    readonly extraMs: (pace: Pace) => number;
  },
) {
  const mark =
    options.mark === undefined
      ? undefined
      : yield* checkMarkLabel(options.mark);
  const pace = yield* resolvePace(options, action.textLength ?? 0);
  const shot = options.screenshot === undefined ? "0" : "1";
  const argv = [action.name, ...action.args(pace, shot)];
  const points = action.points ?? [];
  const limit: HelperLimit = {
    _tag: "Act",
    name: action.name,
    extra: Duration.millis(action.extraMs(pace)),
  };
  const stdout =
    mark === undefined
      ? yield* runPixel(options.id, argv, { points, limit })
      : (yield* runRecording(
          options.id,
          { _tag: "Act", label: mark, argv, points },
          { outcome: "no action was taken", limit },
        )).stdout;
  if (options.screenshot !== undefined) {
    yield* writeOut(options.screenshot, stdout);
  }
  if (options.mark !== undefined && mark !== undefined) {
    yield* reportMark({ label: mark, given: options.mark, wait: false });
  }
});
