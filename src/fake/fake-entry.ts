import { FileSystem } from "@effect/platform";
import { Config, Effect, Option } from "effect";
import { causeText, ProviderError } from "../errors.ts";
import { loginFor } from "../login/provider-login.ts";
import type { ProviderEntry } from "../provider.ts";

// The fake Provider's registry entry, from its own PROOFBOX_FAKE_* settings:
// none when PROOFBOX_FAKE_ROOT is unset. The fake's code loads only when a
// command first asks for it.
export const fakeEntry = Effect.fn("fakeEntry.fakeEntry")(function* (
  fs: FileSystem.FileSystem,
) {
  const fakeRoot = yield* Config.option(Config.string("PROOFBOX_FAKE_ROOT"));
  if (Option.isNone(fakeRoot)) {
    return Option.none<ProviderEntry>();
  }
  const snapshotsRoot = yield* Config.option(
    Config.string("PROOFBOX_FAKE_SNAPSHOTS"),
  );
  const snapshotFail = yield* Config.option(
    Config.literal("push", "pull")("PROOFBOX_FAKE_SNAPSHOT_FAIL"),
  );
  const unreached = yield* Config.option(
    Config.string("PROOFBOX_FAKE_UNREACHED"),
  );
  const listDown = yield* Config.option(
    Config.string("PROOFBOX_FAKE_LIST_DOWN"),
  );
  const deleteDown = yield* Config.option(
    Config.string("PROOFBOX_FAKE_DELETE_DOWN"),
  );
  const createHold = yield* Config.option(
    Config.string("PROOFBOX_FAKE_CREATE_HOLD"),
  );
  const load = yield* Effect.cached(
    Effect.tryPromise({
      try: () => import("./fake-provider.ts"),
      catch: (cause) =>
        new ProviderError({ provider: "fake", reason: causeText(cause) }),
    }).pipe(
      Effect.map((module) =>
        module.makeFakeProvider({
          fs,
          root: fakeRoot.value,
          watch: "process",
          login: loginFor("fake").pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
          ),
          marksLocal: true,
          unreached: Option.getOrUndefined(unreached),
          listDown: Option.getOrUndefined(listDown),
          deleteDown: Option.getOrUndefined(deleteDown),
          createHold: Option.getOrUndefined(
            Option.map(createHold, (path) => module.holdUntilFile(fs, path)),
          ),
          snapshots: Option.isSome(snapshotsRoot)
            ? {
                root: snapshotsRoot.value,
                fail: Option.getOrUndefined(snapshotFail),
              }
            : undefined,
        }),
      ),
    ),
  );
  return Option.some<ProviderEntry>({ name: "fake", idPrefix: "fake", load });
});
