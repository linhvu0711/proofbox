import { FileSystem } from "@effect/platform";
import { Effect } from "effect";
import { isSystemError } from "./errors.ts";

// A missing file reads as undefined; any other failure stays a failure.
export const readOptionalFile = Effect.fn("optionalFile.readOptionalFile")(
  function* (path: string) {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs
      .readFileString(path)
      .pipe(
        Effect.catchTag("SystemError", (error) =>
          isSystemError(error, "NotFound")
            ? Effect.succeed(undefined)
            : Effect.fail(error),
        ),
      );
  },
);
