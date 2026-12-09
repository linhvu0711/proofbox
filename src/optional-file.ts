import { FileSystem } from "@effect/platform";
import { Effect } from "effect";

// A missing file reads as undefined; any other failure stays a failure.
export const readOptionalFile = Effect.fn("optionalFile.readOptionalFile")(
  function* (path: string) {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs
      .readFileString(path)
      .pipe(
        Effect.catchTag("SystemError", (error) =>
          error.reason === "NotFound"
            ? Effect.succeed(undefined)
            : Effect.fail(error),
        ),
      );
  },
);
