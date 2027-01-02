import { FileSystem } from "@effect/platform";
import { Duration, Effect, Schema } from "effect";
import { PACE_SPAN, parseSpan } from "./deadline.ts";
import {
  BadStepsError,
  OutFileError,
  ProviderError,
  platformReason,
} from "./errors.ts";
import {
  type HelperLimit,
  type HelperTable,
  outsideScreen,
  runHelper,
} from "./helper.ts";
import { Progress } from "./progress.ts";
import { runRecording } from "./recording-helper.ts";
import { checkMarkLabel, reportMark } from "./step-mark.ts";

const PIXEL_HELPER: HelperTable = {
  feature: "desktop",
  paths: { linux: "/opt/proofbox/pixel", macos: "/opt/proofbox/pixel" },
};

const CLICK_BUTTONS = { left: "1", middle: "2", right: "3" } as const;

const SCROLL_BUTTONS = { up: "4", down: "5", left: "6", right: "7" } as const;

// The pixel helper turns the wheel once per step, this far apart.
const WHEEL_STEP = Duration.millis(50);

const ScrollSteps = Schema.Number.pipe(Schema.int(), Schema.positive());

export type PixelAction =
  | {
      readonly _tag: "Click";
      readonly x: number;
      readonly y: number;
      readonly button: keyof typeof CLICK_BUTTONS;
      readonly double?: boolean | undefined;
    }
  | { readonly _tag: "Hover"; readonly x: number; readonly y: number }
  | {
      readonly _tag: "Drag";
      readonly x1: number;
      readonly y1: number;
      readonly x2: number;
      readonly y2: number;
    }
  | {
      readonly _tag: "Scroll";
      readonly x: number;
      readonly y: number;
      readonly direction: keyof typeof SCROLL_BUTTONS;
      readonly steps: number;
    }
  | { readonly _tag: "Key"; readonly keys: string }
  | { readonly _tag: "Type"; readonly text: string };

// Each Pixel action's row: the pixel helper's argv after the action name,
// the time the action takes on top of the wait, the points it must find on
// the screen, the letters the Pace caps, and the line it prints when done.
interface ActionRow {
  readonly name: string;
  readonly argv: (pace: Pace, shot: "0" | "1") => ReadonlyArray<string>;
  readonly extra: (pace: Pace) => Duration.Duration;
  readonly points: ReadonlyArray<readonly [number, number]>;
  readonly letters: number;
  readonly done: string;
}

const actionRow = (action: PixelAction): ActionRow => {
  const glideAndSettle = (pace: Pace) =>
    Duration.millis(pace.glideMs + pace.settleMs);
  switch (action._tag) {
    case "Click":
      return {
        // A word of its own: a helper from before the double click refuses it,
        // and would ignore one more argument and click once.
        name: action.double ? "double-click" : "click",
        argv: (pace: Pace, shot: "0" | "1") => [
          String(action.x),
          String(action.y),
          CLICK_BUTTONS[action.button],
          String(pace.glideMs),
          String(pace.settleMs),
          shot,
        ],
        extra: glideAndSettle,
        points: [[action.x, action.y]],
        letters: 0,
        done: `${action.double ? "double clicked" : "clicked"} ${action.x},${action.y}`,
      };
    case "Hover":
      return {
        name: "hover",
        argv: (pace: Pace, shot: "0" | "1") => [
          String(action.x),
          String(action.y),
          String(pace.glideMs),
          String(pace.settleMs),
          shot,
        ],
        extra: glideAndSettle,
        points: [[action.x, action.y]],
        letters: 0,
        done: `hovered ${action.x},${action.y}`,
      };
    case "Drag":
      return {
        name: "drag",
        argv: (pace: Pace, shot: "0" | "1") => [
          String(action.x1),
          String(action.y1),
          String(action.x2),
          String(action.y2),
          String(pace.glideMs),
          String(pace.settleMs),
          shot,
        ],
        // The pointer glides twice: to the start, then to the end.
        extra: (pace: Pace) =>
          Duration.millis(2 * pace.glideMs + pace.settleMs),
        points: [
          [action.x1, action.y1],
          [action.x2, action.y2],
        ],
        letters: 0,
        done: `dragged ${action.x1},${action.y1} to ${action.x2},${action.y2}`,
      };
    case "Scroll":
      return {
        name: "scroll",
        argv: (pace: Pace, shot: "0" | "1") => [
          String(action.x),
          String(action.y),
          SCROLL_BUTTONS[action.direction],
          String(action.steps),
          String(pace.glideMs),
          String(pace.settleMs),
          shot,
        ],
        extra: (pace: Pace) =>
          Duration.sum(
            glideAndSettle(pace),
            Duration.times(WHEEL_STEP, action.steps),
          ),
        points: [[action.x, action.y]],
        letters: 0,
        done: `scrolled ${action.direction} ${action.steps} at ${action.x},${action.y}`,
      };
    case "Key":
      return {
        name: "key",
        argv: (pace: Pace, shot: "0" | "1") => [
          action.keys,
          String(pace.settleMs),
          shot,
        ],
        extra: (pace: Pace) => Duration.millis(pace.settleMs),
        points: [],
        letters: 0,
        done: `pressed ${action.keys}`,
      };
    case "Type": {
      const letters = Array.from(action.text).length;
      return {
        name: "type",
        argv: (pace: Pace, shot: "0" | "1") => [
          String(pace.letterMs),
          String(pace.settleMs),
          shot,
          action.text,
        ],
        extra: (pace: Pace) =>
          Duration.millis(action.text.length * pace.letterMs + pace.settleMs),
        points: [],
        letters: action.text.length,
        done: `typed ${letters} ${letters === 1 ? "letter" : "letters"}`,
      };
    }
  }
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

export const runPixelAction = Effect.fn("pixel.runPixelAction")(function* (
  id: string,
  action: PixelAction,
  options: {
    readonly screenshot?: string | undefined;
    readonly pace: "human" | "fast";
    readonly glide?: string | undefined;
    readonly letter?: string | undefined;
    readonly typeMax?: string | undefined;
    readonly settle?: string | undefined;
    readonly mark?: string | undefined;
  },
) {
  if (action._tag === "Scroll") {
    yield* Schema.decodeUnknown(ScrollSteps)(action.steps).pipe(
      Effect.mapError(() => new BadStepsError({ steps: action.steps })),
    );
  }
  const row = actionRow(action);
  const mark =
    options.mark === undefined
      ? undefined
      : yield* checkMarkLabel(options.mark);
  const pace = yield* resolvePace(options, row.letters);
  const shot = options.screenshot === undefined ? "0" : "1";
  const argv = [row.name, ...row.argv(pace, shot)];
  const limit: HelperLimit = {
    _tag: "Act",
    name: row.name,
    extra: row.extra(pace),
  };
  const stdout =
    mark === undefined
      ? yield* runPixel(id, argv, { points: row.points, limit })
      : (yield* runRecording(
          id,
          { _tag: "Act", label: mark, argv, points: row.points },
          { outcome: "no action was taken", limit },
        )).stdout;
  if (options.screenshot !== undefined) {
    yield* writeOut(options.screenshot, stdout);
  }
  if (options.mark !== undefined && mark !== undefined) {
    yield* reportMark({ label: mark, given: options.mark, wait: false });
  }
  const progress = yield* Progress;
  yield* progress.done(row.done);
}, Effect.scoped);
