import { randomUUID } from "node:crypto";
import { FileSystem } from "@effect/platform";
import type { PlatformError } from "@effect/platform/Error";
import { Effect, Option, Schema } from "effect";
import { ProviderError, platformReason } from "../errors.ts";
import { type HostId, hostFiles } from "../host-files.ts";
import { readOptionalFile } from "../optional-file.ts";
import { HashList } from "./hash-list.ts";

// This machine's copy of the list the Sandbox keeps, so an upload can see
// that nothing changed with no call. It only saves time: a copy that is
// missing, cannot be read, or does not decode is none, and the upload then
// reads the Sandbox's list.
export const readListCopy = Effect.fn("listCopy.readListCopy")(function* (
  id: HostId,
) {
  const { hashList } = yield* hostFiles(id);
  const text = yield* readOptionalFile(hashList).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  return Option.getOrUndefined(
    Schema.decodeUnknownOption(Schema.parseJson(HashList))(text),
  );
});

// A unique temp file renamed over the copy, so a crash never leaves half a
// file. A copy that cannot be saved is ignored.
export const saveListCopy = Effect.fn("listCopy.saveListCopy")(function* (
  id: HostId,
  list: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const { hashList } = yield* hostFiles(id);
  const temp = `${hashList}.${randomUUID()}.tmp`;
  yield* fs.writeFileString(temp, list, { mode: 0o600 }).pipe(
    Effect.zipRight(fs.rename(temp, hashList)),
    Effect.catchAll(() => Effect.ignore(fs.remove(temp, { force: true }))),
  );
});

// A copy that stays after a change would hide that change from the next
// upload, so one that cannot be removed is an error.
export const dropListCopy = Effect.fn("listCopy.dropListCopy")(function* (
  id: HostId,
) {
  const fs = yield* FileSystem.FileSystem;
  const { hashList } = yield* hostFiles(id);
  yield* fs.remove(hashList, { force: true }).pipe(
    Effect.mapError(
      (error: PlatformError) =>
        new ProviderError({
          provider: id.prefix,
          reason: platformReason(error),
        }),
    ),
  );
});
