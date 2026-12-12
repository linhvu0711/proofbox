import { Effect } from "effect";
import type { Os } from "../provider.ts";
import { readActionLog } from "./action-log.ts";
import {
  nothingChanged,
  parseProbe,
  planEdit,
  withoutSpans,
} from "./edit-plan.ts";
import { renderEdit } from "./render-edit.ts";

const CAPTION_FONTS: Readonly<Record<Os, string>> = {
  linux: "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
  macos: "/System/Library/Fonts/Supplemental/Arial.ttf",
};

const PROOF_WIDTH = 1440;

// What record stop builds from a Recording: the edit script and the
// warnings to show, or nothing, since nothing changed on screen.
export type ProofEdit =
  | { readonly _tag: "NothingChanged" }
  | {
      readonly _tag: "Edit";
      readonly script: string;
      readonly warnings: ReadonlyArray<string>;
    };

// The 3 s check finds no Still part in a Recording under 3 s, so such a
// Recording is probed again with this shorter still threshold, in seconds;
// none for any other Recording.
export const shortCheck = (probe: string): number | undefined => {
  const parsed = parseProbe(probe);
  return parsed.freezes.length === 0 && parsed.duration < 3
    ? Math.max(parsed.duration / 4, 0.1)
    : undefined;
};

export const editProof = Effect.fn("proofEdit.editProof")(function* (input: {
  readonly probe: string;
  readonly shortCheck?: string | undefined;
  readonly actionLog: string;
  readonly recording: {
    readonly dir: string;
    readonly start: number;
    readonly stop: number;
    readonly width: number;
    readonly height: number;
  };
  readonly os: Os;
}) {
  const probe = parseProbe(input.probe);
  const check =
    input.shortCheck === undefined ? probe : parseProbe(input.shortCheck);
  // A still Recording under 3 s would give its Wait mark no part to name
  // (#292).
  const [first, ...rest] = check.freezes;
  const allStill =
    first !== undefined &&
    rest.length === 0 &&
    first[0] === 0 &&
    first[1] === undefined;
  const { recording } = input;
  const events = yield* readActionLog(input.actionLog, {
    start: recording.start,
    stop: recording.stop,
    duration: probe.duration,
  });
  // A Step mark or Wait mark says the still screen is the point (ADR 0006).
  if (
    !events.acted &&
    events.marks.length === 0 &&
    events.waits.length === 0 &&
    nothingChanged(check)
  ) {
    return { _tag: "NothingChanged" } satisfies ProofEdit;
  }
  const plan = planEdit({
    duration: probe.duration,
    freezes: withoutSpans(
      allStill ? check.freezes : probe.freezes,
      events.spans,
    ),
    marks: events.marks,
    clicks: events.clicks,
    actions: events.actions,
    waits: events.waits,
  });
  const font = CAPTION_FONTS[input.os];
  const script = renderEdit(
    plan,
    recording.width === PROOF_WIDTH
      ? {
          width: recording.width,
          height: recording.height,
          dir: recording.dir,
          font,
        }
      : {
          width: PROOF_WIDTH,
          height:
            Math.round((recording.height * PROOF_WIDTH) / recording.width / 2) *
            2,
          dir: recording.dir,
          font,
          screen: { width: recording.width, height: recording.height },
        },
  );
  return {
    _tag: "Edit",
    script,
    warnings: plan.unusedWaits.map((wait) =>
      wait.step === 0
        ? `Wait mark "${wait.reason}" found no free Still part before the first Step mark`
        : `Wait mark "${wait.reason}" found no free Still part in step ${wait.step}`,
    ),
  } satisfies ProofEdit;
});
