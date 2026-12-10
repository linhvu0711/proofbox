import { posix } from "node:path";
import { Duration, Effect, Option, Schema, Stream } from "effect";
import { CliOutput } from "../cli-output.ts";
import {
  CaptureBlockedError,
  causeText,
  NoRecordingError,
  NothingChangedError,
  ProviderError,
  RecordingRunningError,
  StopFlagsError,
} from "../errors.ts";
import { formatMb } from "../format-bytes.ts";
import { fetchHelper, type HelperLimit, runHelper } from "../helper.ts";
import { ACTION_LOG_PATHS, RECORD_HELPER } from "../pixel.ts";
import { Progress } from "../progress.ts";
import {
  captionFile,
  rawRecording,
  readActionLog,
} from "../proof/action-log.ts";
import {
  nothingChanged,
  parseProbe,
  planEdit,
  withoutSpans,
} from "../proof/edit-plan.ts";
import { renderEdit } from "../proof/render-edit.ts";
import { encodeUnderLimit, PROOF_SIZE_DEFAULT } from "../proof/size-limit.ts";
import type { Os } from "../provider.ts";

const CAPTION_FONTS: Readonly<Record<Os, string>> = {
  linux: "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
  macos: "/System/Library/Fonts/Supplemental/Arial.ttf",
};

const PROOF_WIDTH = 1440;

// The Act calls `record stop` makes, from the stop to the build, change
// something, so they are never tried again (ADR 0019). Its Download
// fetches are tried once more.
const STOP_LIMIT: HelperLimit = {
  _tag: "Act",
  name: "record stop",
  extra: Duration.zero,
};

const StoppedRecording = Schema.Struct({
  dir: Schema.String,
  start: Schema.Number,
  stop: Schema.Number,
  steps: Schema.Number.pipe(Schema.int(), Schema.nonNegative()),
  width: Schema.Number.pipe(Schema.int(), Schema.positive()),
  height: Schema.Number.pipe(Schema.int(), Schema.positive()),
  blocked: Schema.optional(
    Schema.Literal(
      "the capture stopped",
      "the capture stalled",
      "an alert is on screen",
    ),
  ),
});

export const startRecording = Effect.fn("record.startRecording")(function* (
  id: string,
) {
  const started = yield* runHelper(id, RECORD_HELPER, ["start"], {
    outcome: "no Recording was started",
    limit: { _tag: "Act", name: "record start", extra: Duration.zero },
  });
  if (started.code === 4) {
    return yield* new RecordingRunningError({ id });
  }
  if (started.code !== 0) {
    return yield* new ProviderError({
      provider: started.provider,
      reason: `Recording helper failed: ${started.stderr}`,
    });
  }
  const progress = yield* Progress;
  yield* progress.done("Recording started");
  yield* progress.hint(
    `stop it with proofbox record stop ${id} --out proof.mp4`,
  );
}, Effect.scoped);

// A Step mark's label, as `mark` set it (cut to 60 characters): the helper keeps it
// in the Step's caption file (`captionFile`), with no newline.
const readStepLabel = Effect.fn("record.readStepLabel")(function* (
  id: string,
  dir: string,
  step: number,
) {
  const caption = yield* runHelper(
    id,
    RECORD_HELPER,
    ["fetch", captionFile(dir, step)],
    {
      outcome: "no Proof video was made",
      limit: { _tag: "Download", name: "Step label" },
    },
  );
  if (caption.code !== 0) {
    return yield* new ProviderError({
      provider: caption.provider,
      reason: `Recording helper failed: ${caption.stderr}`,
    });
  }
  return caption.stdout.toString("utf8");
});

// Why a fetch that ran did not save: its last stderr line, else its exit.
const fetchFailure = (code: number | undefined, stderr: string) => {
  const last = stderr.split("\n").at(-1) ?? "";
  if (last !== "") {
    return last;
  }
  return code === undefined ? "no exit code" : `exit ${code}`;
};

// How a stop ends: download the Proof video to `out`, or discard the
// Recording.
type StopEnding =
  | { readonly _tag: "Out"; readonly out: string }
  | { readonly _tag: "Discard" };

export const stopRecording = Effect.fn("record.stopRecording")(
  function* (options: {
    readonly id: string;
    readonly out?: string | undefined;
    readonly discard?: boolean | undefined;
    readonly maxSize?: number | undefined;
    readonly json?: boolean | undefined;
  }) {
    if (options.out === undefined && options.discard !== true) {
      return yield* new StopFlagsError({ both: false });
    }
    if (options.out !== undefined && options.discard === true) {
      return yield* new StopFlagsError({ both: true });
    }
    const ending: StopEnding =
      options.out === undefined
        ? { _tag: "Discard" }
        : { _tag: "Out", out: options.out };
    const helperFailed = (result: {
      readonly provider: string;
      readonly code: number | undefined;
      readonly stderr: string;
    }) =>
      new ProviderError({
        provider: result.provider,
        reason: `Recording helper failed: ${result.stderr}`,
      });
    const stopped = yield* runHelper(options.id, RECORD_HELPER, ["stop"], {
      outcome: "no Recording was stopped",
      limit: STOP_LIMIT,
    });
    if (stopped.code === 5) {
      return yield* new NoRecordingError({ id: options.id });
    }
    if (stopped.code !== 0) {
      return yield* helperFailed(stopped);
    }
    const info = yield* Schema.decodeUnknown(
      Schema.parseJson(StoppedRecording),
    )(stopped.stdout.toString("utf8").trim());
    const base =
      ending._tag === "Out" ? ending.out.replace(/\.[^./\\]+$/, "") : "proof";
    if (info.blocked !== undefined) {
      const screen = yield* fetchHelper(
        options.id,
        RECORD_HELPER,
        posix.join(info.dir, "blocked.png"),
        `${base}-blocked.png`,
        { outcome: "no Proof video was made", name: "blocked-screen image" },
      ).pipe(
        Effect.map((fetched) =>
          fetched.code === 0
            ? { saved: `${base}-blocked.png` }
            : { lost: fetchFailure(fetched.code, fetched.stderr) },
        ),
        // The blocked capture is what the caller must hear about; a
        // screen that cannot be fetched only loses its screenshot, and
        // the message says why.
        Effect.catchAll((error) => Effect.succeed({ lost: causeText(error) })),
      );
      return yield* new CaptureBlockedError({
        id: options.id,
        what: info.blocked,
        screen,
      });
    }
    if (ending._tag === "Discard") {
      const output = yield* CliOutput;
      const progress = yield* Progress;
      yield* progress.note(
        `discarded the Recording; nothing was downloaded. The raw Recording stays at ${rawRecording(info.dir)}`,
      );
      if (options.json === true) {
        yield* output.out(
          `${JSON.stringify({ discarded: true, raw: rawRecording(info.dir) })}\n`,
        );
      }
      return;
    }
    const out = ending.out;
    // Checking and building the Proof video run as long as the Recording,
    // so they get its length on top of the wait.
    const buildLimit: HelperLimit = {
      ...STOP_LIMIT,
      extra: Duration.seconds(info.stop - info.start),
    };
    const buildProof = Effect.gen(function* () {
      const probed = yield* runHelper(
        options.id,
        RECORD_HELPER,
        ["probe", info.dir],
        { outcome: "no Proof video was made", limit: buildLimit },
      );
      if (probed.code !== 0) {
        return yield* helperFailed(probed);
      }
      const probe = parseProbe(probed.stdout.toString("utf8"));
      let check = probe;
      if (probe.freezes.length === 0 && probe.duration < 3) {
        const again = yield* runHelper(
          options.id,
          RECORD_HELPER,
          ["probe", info.dir, String(Math.max(probe.duration / 4, 0.1))],
          { outcome: "no Proof video was made", limit: buildLimit },
        );
        if (again.code !== 0) {
          return yield* helperFailed(again);
        }
        check = parseProbe(again.stdout.toString("utf8"));
      }
      // The 3 s check finds no Still part in a Recording under 3 s, so a
      // still one would give its Wait mark no part to name (#292).
      const [first, ...rest] = check.freezes;
      const allStill =
        first !== undefined &&
        rest.length === 0 &&
        first[0] === 0 &&
        first[1] === undefined;
      const actionLog = yield* runHelper(
        options.id,
        RECORD_HELPER,
        ["fetch", ACTION_LOG_PATHS[stopped.os]],
        {
          outcome: "no Proof video was made",
          limit: { _tag: "Download", name: "Action log" },
        },
      );
      if (actionLog.code !== 0) {
        return yield* helperFailed(actionLog);
      }
      const events = yield* readActionLog(actionLog.stdout.toString("utf8"), {
        start: info.start,
        stop: info.stop,
        duration: probe.duration,
      });
      // A Step mark or Wait mark says the still screen is the point (ADR 0006).
      if (
        !events.acted &&
        events.marks.length === 0 &&
        events.waits.length === 0 &&
        nothingChanged(check)
      ) {
        return yield* new NothingChangedError({
          id: options.id,
          raw: rawRecording(info.dir),
        });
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
      const progress = yield* Progress;
      for (const wait of plan.unusedWaits) {
        yield* progress.warn(
          wait.step === 0
            ? `Wait mark "${wait.reason}" found no free Still part before the first Step mark`
            : `Wait mark "${wait.reason}" found no free Still part in step ${wait.step}`,
        );
      }
      const script = renderEdit(
        plan,
        info.width === PROOF_WIDTH
          ? {
              width: info.width,
              height: info.height,
              dir: info.dir,
              font: CAPTION_FONTS[stopped.os],
            }
          : {
              width: PROOF_WIDTH,
              height:
                Math.round((info.height * PROOF_WIDTH) / info.width / 2) * 2,
              dir: info.dir,
              font: CAPTION_FONTS[stopped.os],
              screen: { width: info.width, height: info.height },
            },
      );
      const encode = Effect.fn("record.encode")(function* (crf: number) {
        const built = yield* runHelper(
          options.id,
          RECORD_HELPER,
          ["build", info.dir, String(crf)],
          {
            outcome: "no Proof video was made",
            stdin: Stream.make(new TextEncoder().encode(script)),
            limit: buildLimit,
          },
        );
        if (built.code !== 0) {
          return yield* helperFailed(built);
        }
        return Number(built.stdout.toString("utf8").trim());
      });
      return yield* encodeUnderLimit(encode, {
        limit,
        raw: rawRecording(info.dir),
      });
    });
    const limit = options.maxSize ?? PROOF_SIZE_DEFAULT;
    const progress = yield* Progress;
    const bytes = yield* progress.step("building the Proof video", buildProof);
    const video = yield* fetchHelper(
      options.id,
      RECORD_HELPER,
      posix.join(info.dir, "proof.mp4"),
      out,
      { outcome: "no Proof video was made", name: "Proof video" },
    );
    if (video.code !== 0) {
      return yield* helperFailed(video);
    }
    const screenshots: Array<{
      readonly step: number;
      readonly label?: string;
      readonly path: string;
    }> = [];
    for (let k = 1; k <= info.steps; k++) {
      const path = `${base}-${k}.png`;
      const shot = yield* fetchHelper(
        options.id,
        RECORD_HELPER,
        posix.join(info.dir, `shot-${k}.png`),
        path,
        { outcome: "no Proof video was made", name: "Proof screenshot" },
      );
      if (shot.code !== 0) {
        return yield* helperFailed(shot);
      }
      // Only the JSON holds the labels, so a plain path for a program reads
      // none.
      screenshots.push(
        options.json === true
          ? {
              step: k,
              label: yield* readStepLabel(options.id, info.dir, k),
              path,
            }
          : { step: k, path },
      );
    }
    const output = yield* CliOutput;
    if (options.json === true) {
      yield* output.out(`${JSON.stringify({ video: out, screenshots })}\n`);
      return;
    }
    const lines = [out, ...screenshots.map((shot) => shot.path)];
    yield* output.out(`${lines.join("\n")}\n`);
    yield* progress.hint(
      `Proof video ${out}, ${formatMb(bytes)} MB of the ${formatMb(limit)} MB Size limit`,
    );
    // The files are saved by now; a label that cannot be read only leaves
    // its line without one.
    for (const shot of screenshots) {
      yield* progress.hint(
        readStepLabel(options.id, info.dir, shot.step).pipe(
          Effect.option,
          Effect.map((label) =>
            Option.match(label, {
              onNone: () => `Proof screenshot ${shot.path}, Step ${shot.step}`,
              onSome: (text) =>
                `Proof screenshot ${shot.path}, Step ${shot.step} "${text}"`,
            }),
          ),
        ),
      );
    }
  },
  Effect.scoped,
);
