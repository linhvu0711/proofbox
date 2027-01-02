import { posix } from "node:path";
import { Effect, Schema, Stream } from "effect";
import {
  causeText,
  NoRecordingError,
  ProviderError,
  RecordingRunningError,
} from "./errors.ts";
import {
  fetchHelper,
  type HelperLimit,
  type HelperTable,
  outsideScreen,
  runHelper,
} from "./helper.ts";
import type { Os } from "./provider.ts";

export const RECORD_HELPER: HelperTable = {
  feature: "recording",
  paths: { linux: "/opt/proofbox/record", macos: "/opt/proofbox/record" },
};

export const ACTION_LOG_PATHS: Readonly<Record<Os, string>> = {
  linux: "/run/proofbox/action-log.jsonl",
  macos: "/var/lib/proofbox/action-log.jsonl",
};

const ActionLine = Schema.Struct({
  t: Schema.Number,
  kind: Schema.Literal(
    "screenshot",
    "click",
    "hover",
    "type",
    "typed",
    "key",
    "scroll",
    "drag",
    "mark",
  ),
  x: Schema.Number.pipe(Schema.int()),
  y: Schema.Number.pipe(Schema.int()),
  toX: Schema.optional(Schema.Number.pipe(Schema.int())),
  toY: Schema.optional(Schema.Number.pipe(Schema.int())),
  step: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.positive())),
});

const WaitLine = Schema.Struct({
  t: Schema.Number,
  kind: Schema.Literal("wait"),
  x: Schema.Number.pipe(Schema.int()),
  y: Schema.Number.pipe(Schema.int()),
  reason: Schema.String,
});

export const ActionLogLine = Schema.Union(ActionLine, WaitLine);

// One call of the Recording helper (images/linux/record.sh,
// images/macos/record.sh).
export type RecordingCall =
  | { readonly _tag: "Start" }
  | { readonly _tag: "Stop" }
  | { readonly _tag: "Mark"; readonly label: string }
  | { readonly _tag: "Wait"; readonly reason: string }
  | {
      readonly _tag: "Act";
      readonly label: string;
      readonly argv: ReadonlyArray<string>;
      readonly points: ReadonlyArray<readonly [number, number]>;
    }
  | {
      readonly _tag: "Probe";
      readonly dir: string;
      readonly still?: number | undefined;
    }
  | { readonly _tag: "Fetch"; readonly path: string }
  | {
      readonly _tag: "Build";
      readonly dir: string;
      readonly crf: number;
      readonly script: string;
    };

const argvOf = (call: RecordingCall): ReadonlyArray<string> => {
  switch (call._tag) {
    case "Start":
      return ["start"];
    case "Stop":
      return ["stop"];
    case "Mark":
      return ["mark", call.label];
    case "Wait":
      return ["wait", JSON.stringify(call.reason)];
    case "Act":
      return ["act", call.label, ...call.argv];
    case "Probe":
      return call.still === undefined
        ? ["probe", call.dir]
        : ["probe", call.dir, String(call.still)];
    case "Fetch":
      return ["fetch", call.path];
    case "Build":
      return ["build", call.dir, String(call.crf)];
  }
};

const helperFailed = (provider: string, stderr: string) =>
  new ProviderError({
    provider,
    reason: `Recording helper failed: ${stderr}`,
  });

export const runRecording = Effect.fn("recordingHelper.runRecording")(
  function* (
    id: string,
    call: RecordingCall,
    options: { readonly outcome: string; readonly limit: HelperLimit },
  ) {
    const result = yield* runHelper(id, RECORD_HELPER, argvOf(call), {
      outcome: options.outcome,
      limit: options.limit,
      ...(call._tag === "Build"
        ? { stdin: Stream.make(new TextEncoder().encode(call.script)) }
        : {}),
    });
    switch (result.code) {
      case 0:
        return { stdout: result.stdout, os: result.os };
      case 5:
        return yield* new NoRecordingError({ id });
      case 4:
        return yield* new RecordingRunningError({ id });
      case 3:
        return yield* outsideScreen(
          result.stdout,
          call._tag === "Act" ? call.points : [],
        );
      default:
        return yield* helperFailed(result.provider, result.stderr);
    }
  },
);

export const fetchRecording = Effect.fn("recordingHelper.fetchRecording")(
  function* (
    id: string,
    remote: string,
    dest: string,
    options: { readonly outcome: string; readonly name: string },
  ) {
    const fetched = yield* fetchHelper(
      id,
      RECORD_HELPER,
      remote,
      dest,
      options,
    );
    if (fetched.code !== 0) {
      return yield* helperFailed(fetched.provider, fetched.stderr);
    }
  },
);

// Why a fetch that ran did not save: its last stderr line, else its exit.
const fetchFailure = (code: number | undefined, stderr: string) => {
  const last = stderr.split("\n").at(-1) ?? "";
  if (last !== "") {
    return last;
  }
  return code === undefined ? "no exit code" : `exit ${code}`;
};

// Saves the blocked screen of a Recording to `dest`, or says why it could
// not. The blocked capture is what the caller must hear about; a screen that
// cannot be fetched only loses its screenshot, and the message says why.
export const saveBlockedScreen = Effect.fn("recordingHelper.saveBlockedScreen")(
  function* (id: string, dir: string, dest: string) {
    return yield* fetchHelper(
      id,
      RECORD_HELPER,
      posix.join(dir, "blocked.png"),
      dest,
      { outcome: "no Proof video was made", name: "blocked-screen image" },
    ).pipe(
      Effect.map(
        (fetched): { readonly saved: string } | { readonly lost: string } =>
          fetched.code === 0
            ? { saved: dest }
            : { lost: fetchFailure(fetched.code, fetched.stderr) },
      ),
      Effect.catchAll((error) => Effect.succeed({ lost: causeText(error) })),
    );
  },
);
