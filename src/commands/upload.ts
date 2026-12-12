import { Effect } from "effect";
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
    yield* sendWorkFolder(args.id, work);
  },
  Effect.scoped,
);
