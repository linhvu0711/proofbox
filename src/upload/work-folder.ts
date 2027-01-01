import { dirname, join, resolve } from "node:path";
import { CommandExecutor } from "@effect/platform";
import { Duration, Effect, Option, Schema, Stream } from "effect";
import { collectEvents } from "../command-events.ts";
import { causeText, ProviderError, WorkFolderTooBigError } from "../errors.ts";
import { withFileLock } from "../file-lock.ts";
import type { HeldSandbox } from "../held-sandbox.ts";
import { KeeperClient } from "../keeper/keeper-client.ts";
import { runtimeDir } from "../keeper/paths.ts";
import { Progress } from "../progress.ts";
import { fileStem } from "../sandbox-id.ts";
import { diffHashList, HashList, toHashList } from "./hash-list.ts";
import { packFiles } from "./pack.ts";
import { unpackInSandbox } from "./unpack.ts";
import { listWorkFiles, type WorkFile } from "./work-files.ts";

// A Work folder read once: its files, checked against the size limit.
export interface WorkFolder {
  readonly folder: string;
  readonly files: ReadonlyArray<WorkFile>;
  readonly limit: number;
}

export const readWorkFolder = Effect.fn("workFolder.readWorkFolder")(function* (
  folder: string,
  maxSize: number,
) {
  const files = yield* listWorkFiles(resolve(folder));
  const bytes = files.reduce((total, file) => total + file.size, 0);
  if (bytes > maxSize) {
    return yield* new WorkFolderTooBigError({ bytes, limit: maxSize });
  }
  return { folder, files, limit: maxSize };
});

// A saved list lives in the Sandbox; check paths before they reach rm
// and tar so a tampered one cannot point the sync outside the Work
// folder.
const pathOutsideWork = (path: string) =>
  path === "" ||
  path.startsWith("/") ||
  path.includes("\0") ||
  path.split("/").includes("..");

// Two uploads at once could interleave rm, tar, and the list write;
// a lock dir in the runtime folder serializes them on the Caller.
const withUploadLock = Effect.fn("workFolder.withUploadLock")(function* <
  A,
  E,
  R,
>(provider: string, name: string, effect: Effect.Effect<A, E, R>) {
  const dir = yield* runtimeDir(provider);
  const lockDir = join(dir, `upload-${name}.lock`);
  const reason = `another upload to ${name} is in flight; delete ${lockDir} if it is stale`;
  return yield* withFileLock({
    dir: lockDir,
    wait: Duration.minutes(1),
    busy: () => new ProviderError({ provider, reason }),
    failed: (cause) =>
      new ProviderError({
        provider,
        reason: causeText(cause),
      }),
  })(effect);
});

// The list the Sandbox keeps of what it was last sent. A missing list, or
// one that does not decode, is no list: both resend every file. A Keeper or
// Provider failure fails the upload.
const readSandboxList = Effect.fn("workFolder.readSandboxList")(function* (
  held: HeldSandbox,
) {
  const keeper = yield* KeeperClient;
  const { exitCode, stdout } = yield* collectEvents(
    yield* keeper.exec(held.id, ["cat", held.files.hashList]),
  );
  return exitCode === 0
    ? Option.getOrUndefined(
        Schema.decodeUnknownOption(Schema.parseJson(HashList))(stdout),
      )
    : undefined;
});

const ancestorsOf = (paths: ReadonlyArray<string>) => {
  const ancestors = new Set<string>();
  for (const path of paths) {
    for (let dir = dirname(path); dir !== "."; dir = dirname(dir)) {
      ancestors.add(dir);
    }
  }
  return [...ancestors];
};

export const sendWorkFolder = Effect.fn("workFolder.sendWorkFolder")(function* (
  held: HeldSandbox,
  work: WorkFolder,
) {
  const progress = yield* Progress;
  const executor = yield* CommandExecutor.CommandExecutor;
  const diff = yield* progress.step(
    "uploading Work folder",
    withUploadLock(
      held.provider.idPrefix,
      fileStem({ name: held.info.name, region: held.info.region }),
      Effect.gen(function* () {
        const old = yield* readSandboxList(held);
        const diff = diffHashList(old, work.files);
        if (
          [...diff.send, ...diff.remove].some((path) => pathOutsideWork(path))
        ) {
          return yield* new ProviderError({
            provider: held.provider.name,
            reason:
              "a Work file path is absolute or escapes the Work folder; delete the hash list in the state dir to reset",
          });
        }
        if (
          old !== undefined &&
          diff.send.length === 0 &&
          diff.remove.length === 0
        ) {
          return diff;
        }
        const list = yield* Schema.encode(Schema.parseJson(HashList))(
          toHashList(work.files),
        ).pipe(
          Effect.mapError(
            (error) =>
              new ProviderError({
                provider: held.provider.name,
                reason: causeText(error),
              }),
          ),
        );
        const unpack = (
          send: ReadonlyArray<string>,
          ancestors: ReadonlyArray<string>,
        ) =>
          unpackInSandbox(held, {
            ancestors,
            remove: diff.remove,
            list,
            archive:
              send.length === 0
                ? undefined
                : packFiles(work.folder, held.id, send, work.limit).pipe(
                    Stream.provideService(
                      CommandExecutor.CommandExecutor,
                      executor,
                    ),
                  ),
          });
        const dropped = yield* unpack(
          diff.send,
          ancestorsOf([...diff.send, ...diff.remove]),
        );
        if (dropped.length === 0) {
          return diff;
        }
        // A dropped link took every uploaded file under it; siblings that
        // did not change are not in the send list, so add the Caller's own
        // files below each one. A tracked link that gets dropped is resent
        // anyway, since a kind change puts it in the send list.
        const send = new Set(diff.send);
        for (const { path } of work.files) {
          if (dropped.some((dir) => path.startsWith(`${dir}/`))) {
            send.add(path);
          }
        }
        const resend = [...send].sort();
        yield* unpack(resend, []);
        return { send: resend, remove: diff.remove };
      }),
    ),
  );
  yield* progress.note(
    `sent ${diff.send.length} ${diff.send.length === 1 ? "file" : "files"}, removed ${diff.remove.length} ${diff.remove.length === 1 ? "file" : "files"}`,
  );
});
