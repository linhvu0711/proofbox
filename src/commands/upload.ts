import { Effect } from "effect";
import { NextStepError } from "../errors.ts";
import { holdSandbox } from "../held-sandbox.ts";
import { MAX_SIZE_DEFAULT } from "../upload/max-size.ts";
import { readWorkFolder, sendWorkFolder } from "../upload/work-folder.ts";

export const uploadWorkFolder = Effect.fn("upload.uploadWorkFolder")(
  function* (args: {
    readonly id: string;
    readonly folder: string;
    readonly maxSize?: number | undefined;
  }) {
    const work = yield* readWorkFolder(
      args.folder,
      args.maxSize ?? MAX_SIZE_DEFAULT,
    );
    const held = yield* holdSandbox(args.id);
    yield* sendWorkFolder(held, work).pipe(
      Effect.catchTag("UploadFailedError", (error) =>
        Effect.fail(
          new NextStepError({
            error,
            next: "Run upload again; it sends every file.",
          }),
        ),
      ),
    );
  },
  Effect.scoped,
);
