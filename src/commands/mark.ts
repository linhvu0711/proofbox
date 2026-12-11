import { Duration, Effect } from "effect";
import { runRecording } from "../recording-helper.ts";
import { checkMarkLabel, reportMark } from "../step-mark.ts";

export const setMark = Effect.fn("mark.setMark")(function* (options: {
  readonly id: string;
  readonly label: string;
  readonly wait: boolean;
}) {
  const label = yield* checkMarkLabel(options.label);
  yield* runRecording(
    options.id,
    options.wait ? { _tag: "Wait", reason: label } : { _tag: "Mark", label },
    {
      outcome: options.wait ? "no Wait mark was set" : "no Step mark was set",
      limit: { _tag: "Act", name: "mark", extra: Duration.zero },
    },
  );
  yield* reportMark({ label, given: options.label, wait: options.wait });
}, Effect.scoped);
