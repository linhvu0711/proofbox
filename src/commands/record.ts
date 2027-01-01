import { posix } from "node:path";
import { Duration, Effect, Option, Schema } from "effect";
import { CliOutput } from "../cli-output.ts";
import {
  CaptureBlockedError,
  NothingChangedError,
  StopFlagsError,
} from "../errors.ts";
import { formatMb } from "../format-bytes.ts";
import type { HelperLimit } from "../helper.ts";
import { Progress } from "../progress.ts";
import { captionFile, rawRecording } from "../proof/action-log.ts";
import { editProof, shortCheck } from "../proof/proof-edit.ts";
import { encodeUnderLimit, PROOF_SIZE_DEFAULT } from "../proof/size-limit.ts";
import {
  ACTION_LOG_PATHS,
  fetchRecording,
  runRecording,
  saveBlockedScreen,
} from "../recording-helper.ts";
import { Style } from "../style.ts";

// The Act calls `record stop` makes, from the stop to the build, change
// something, so they are never tried again (ADR 0019). Its Download
// fetches are tried once more.
const STOP_LIMIT: HelperLimit = {
  _tag: "Act",
  name: "record stop",
  extra: Duration.zero,
};

// Each download is an ssh session of its own, and sshd takes ten on one
// connection (its MaxSessions); this leaves room for other commands.
const DOWNLOADS_AT_ONCE = 6;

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
  yield* runRecording(
    id,
    { _tag: "Start" },
    {
      outcome: "no Recording was started",
      limit: { _tag: "Act", name: "record start", extra: Duration.zero },
    },
  );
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
  const caption = yield* runRecording(
    id,
    { _tag: "Fetch", path: captionFile(dir, step) },
    {
      outcome: "no Proof video was made",
      limit: { _tag: "Download", name: "Step label" },
    },
  );
  return caption.stdout.toString("utf8");
});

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
    const stopped = yield* runRecording(
      options.id,
      { _tag: "Stop" },
      { outcome: "no Recording was stopped", limit: STOP_LIMIT },
    );
    const info = yield* Schema.decodeUnknown(
      Schema.parseJson(StoppedRecording),
    )(stopped.stdout.toString("utf8").trim());
    const base =
      ending._tag === "Out" ? ending.out.replace(/\.[^./\\]+$/, "") : "proof";
    if (info.blocked !== undefined) {
      const screen = yield* saveBlockedScreen(
        options.id,
        info.dir,
        `${base}-blocked.png`,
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
    const check = Effect.gen(function* () {
      const probed = yield* runRecording(
        options.id,
        { _tag: "Probe", dir: info.dir },
        { outcome: "no Proof video was made", limit: buildLimit },
      );
      const probe = probed.stdout.toString("utf8");
      const still = shortCheck(probe);
      const again =
        still === undefined
          ? undefined
          : yield* runRecording(
              options.id,
              { _tag: "Probe", dir: info.dir, still },
              { outcome: "no Proof video was made", limit: buildLimit },
            );
      return { probe, shortCheck: again?.stdout.toString("utf8") };
    });
    const buildProof = Effect.gen(function* () {
      const [checked, actionLog] = yield* Effect.all(
        [
          check,
          runRecording(
            options.id,
            { _tag: "Fetch", path: ACTION_LOG_PATHS[stopped.os] },
            {
              outcome: "no Proof video was made",
              limit: { _tag: "Download", name: "Action log" },
            },
          ),
        ],
        { concurrency: "unbounded" },
      );
      const edit = yield* editProof({
        ...checked,
        actionLog: actionLog.stdout.toString("utf8"),
        recording: info,
        os: stopped.os,
      });
      if (edit._tag === "NothingChanged") {
        return yield* new NothingChangedError({
          id: options.id,
          raw: rawRecording(info.dir),
        });
      }
      const progress = yield* Progress;
      for (const warning of edit.warnings) {
        yield* progress.warn(warning);
      }
      const { script } = edit;
      const encode = Effect.fn("record.encode")(function* (crf: number) {
        const built = yield* runRecording(
          options.id,
          { _tag: "Build", dir: info.dir, crf, script },
          { outcome: "no Proof video was made", limit: buildLimit },
        );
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
    yield* fetchRecording(options.id, posix.join(info.dir, "proof.mp4"), out, {
      outcome: "no Proof video was made",
      name: "Proof video",
    });
    // The JSON needs each label. A person's output goes on without one that
    // cannot be read, and a plain path for a program reads none.
    const style = yield* Style;
    const labelOf = (step: number) => {
      const label = readStepLabel(options.id, info.dir, step);
      return options.json === true
        ? label
        : style.look
          ? Effect.map(Effect.option(label), Option.getOrUndefined)
          : Effect.succeed(undefined);
    };
    const downloads = yield* Effect.makeSemaphore(DOWNLOADS_AT_ONCE);
    const screenshots = yield* Effect.forEach(
      Array.from({ length: info.steps }, (_, index) => index + 1),
      (step) => {
        const path = `${base}-${step}.png`;
        return Effect.all(
          {
            step: Effect.succeed(step),
            label: downloads.withPermits(1)(labelOf(step)),
            path: downloads.withPermits(1)(
              fetchRecording(
                options.id,
                posix.join(info.dir, `shot-${step}.png`),
                path,
                {
                  outcome: "no Proof video was made",
                  name: "Proof screenshot",
                },
              ).pipe(Effect.as(path)),
            ),
          },
          { concurrency: "unbounded" },
        );
      },
      { concurrency: "unbounded" },
    );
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
    for (const { step, label, path } of screenshots) {
      yield* progress.hint(
        label === undefined
          ? `Proof screenshot ${path}, Step ${step}`
          : `Proof screenshot ${path}, Step ${step} "${label}"`,
      );
    }
  },
  Effect.scoped,
);
