import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CommandExecutor, FileSystem } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { ConfigProvider, Deferred, Effect, Fiber, Layer, Ref } from "effect";
import { describe, expect } from "vitest";
import { makeFakeProvider } from "../src/fake/fake-provider.ts";
import { KeeperClient } from "../src/keeper/keeper-client.ts";
import { logOut, withCreateMark } from "../src/local-sandboxes.ts";
import { readLogins } from "../src/login/logins-file.ts";
import { type Provider, Providers } from "../src/provider.ts";
import { scopedTempDir } from "./support/cli.ts";
import { nodeFs } from "./support/node-fs.ts";
import { providerEntry } from "./support/providers.ts";

// macOS's per-user tmpdir is long; the runtime dir stays short, as in
// `test/support/cli.ts`.
const tempDir = (prefix: string) =>
  scopedTempDir(prefix, process.platform === "darwin" ? "/tmp" : tmpdir());

const saveFakeLogin = Effect.fn("localSandboxes.saveFakeLogin")(function* (
  home: string,
) {
  yield* (yield* FileSystem.FileSystem).writeFileString(
    join(home, ".config", "proofbox", "logins.json"),
    '{"fake":{"way":"token","token":"t0k"}}',
  );
});

// A machine with a saved fake login: its HOME, its runtime dir, and the
// fake Provider. Its folders go with the test's scope.
const makeMachine = Effect.fn("localSandboxes.makeMachine")(function* (
  options: {
    readonly envToken?: boolean;
    readonly noLogin?: boolean;
    readonly loginFiles?: Provider["loginFiles"];
    // The runtime dir is a regular file, so nothing in it can be read.
    readonly runtimeIsFile?: boolean;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* tempDir("proofbox-home-");
  const runtime =
    options.runtimeIsFile === true
      ? join(yield* tempDir("proofbox-file-"), "f")
      : yield* tempDir("proofbox-runtime-");
  if (options.runtimeIsFile === true) {
    yield* fs.writeFileString(runtime, "x");
  }
  const root = yield* tempDir("proofbox-fake-");
  yield* fs.makeDirectory(join(home, ".config", "proofbox"), {
    recursive: true,
  });
  yield* saveFakeLogin(home);
  const fake = makeFakeProvider({ fs: nodeFs, root, watch: "none" });
  const provider: Provider = {
    ...fake,
    ...(options.noLogin === true ? { login: { _tag: "None" } } : {}),
    ...(options.loginFiles === undefined
      ? {}
      : { loginFiles: options.loginFiles }),
  };
  const config = new Map([
    ["HOME", home],
    ["PROOFBOX_RUNTIME_DIR", runtime],
    ...(options.envToken === true
      ? [["PROOFBOX_FAKE_TOKEN", "t0k"] as const]
      : []),
  ]);
  const providers = Layer.succeed(
    Providers,
    new Map([["fake", providerEntry(provider)]]),
  );
  return {
    home,
    runtime,
    provider,
    // The Keeper stop is a border: the direct client stops nothing.
    configured: <A, E>(
      effect: Effect.Effect<
        A,
        E,
        KeeperClient | CommandExecutor.CommandExecutor | FileSystem.FileSystem
      >,
    ) =>
      effect.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeContext.layer,
            KeeperClient.Direct.pipe(Layer.provide(providers)),
          ),
        ),
        Effect.withConfigProvider(ConfigProvider.fromMap(config)),
      ),
  };
}, Effect.provide(NodeContext.layer));

const savedLogins = Effect.fn("localSandboxes.savedLogins")(function* (
  home: string,
) {
  const text = yield* (yield* FileSystem.FileSystem).readFileString(
    join(home, ".config", "proofbox", "logins.json"),
  );
  return JSON.parse(text) as unknown;
});

// Each create mark in the runtime dir, as its lines.
const marks = Effect.fn("localSandboxes.marks")(function* (runtime: string) {
  const fs = yield* FileSystem.FileSystem;
  const names = (yield* fs.readDirectory(runtime)).filter((name) =>
    name.startsWith("fake-creating-"),
  );
  return yield* Effect.forEach(names, (name) =>
    Effect.map(fs.readFileString(join(runtime, name)), (text) =>
      text.split("\n"),
    ),
  );
});

const ownsPid1 = () => {
  try {
    process.kill(1, 0);
    return true;
  } catch {
    return false;
  }
};

describe("Create marks", () => {
  it.scopedLive(
    "a create mark holds its process id and start time while the create runs, and goes when it ends",
    () =>
      // Given
      Effect.flatMap(makeMachine(), (machine) =>
        Effect.gen(function* () {
          // When
          const during = yield* withCreateMark(
            machine.provider,
            marks(machine.runtime),
          );
          // Then
          expect(during).toHaveLength(1);
          expect(during[0]?.[0]).toBe(String(process.pid));
          expect(during[0]?.[1]).not.toBe("");
          expect(yield* marks(machine.runtime)).toEqual([]);
        }).pipe(machine.configured),
      ),
  );

  it.scopedLive("a create with the env token set leaves no mark", () =>
    // Given
    Effect.flatMap(makeMachine({ envToken: true }), (machine) =>
      Effect.gen(function* () {
        // When
        const during = yield* withCreateMark(
          machine.provider,
          marks(machine.runtime),
        );
        // Then
        expect(during).toEqual([]);
      }).pipe(machine.configured),
    ),
  );

  it.scopedLive("a create on a Provider with no login leaves no mark", () =>
    // Given
    Effect.flatMap(makeMachine({ noLogin: true }), (machine) =>
      Effect.gen(function* () {
        // When
        const during = yield* withCreateMark(
          machine.provider,
          marks(machine.runtime),
        );
        // Then
        expect(during).toEqual([]);
      }).pipe(machine.configured),
    ),
  );
});

describe("Logout and creates", () => {
  it.scopedLive(
    "a create marked before logout's last look holds logout until it ends",
    () =>
      // Given
      Effect.flatMap(makeMachine(), (machine) =>
        Effect.gen(function* () {
          const marked = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const waiting = yield* Deferred.make<number>();
          // When
          const create = yield* Effect.fork(
            withCreateMark(
              machine.provider,
              Deferred.succeed(marked, undefined).pipe(
                Effect.zipRight(Deferred.await(release)),
                Effect.zipRight(readLogins),
              ),
            ),
          );
          yield* Deferred.await(marked);
          const logout = yield* Effect.fork(
            logOut(machine.provider, (creates) =>
              Deferred.succeed(waiting, creates),
            ),
          );
          const waited = yield* Deferred.await(waiting);
          yield* Deferred.succeed(release, undefined);
          const seen = yield* Fiber.join(create);
          const result = yield* Fiber.join(logout);
          // Then
          expect(waited).toBe(1);
          expect(Object.keys(seen)).toEqual(["fake"]);
          expect(result).toEqual({
            _tag: "LoggedOut",
            deleted: [],
            elsewhere: [],
            unfinishedElsewhere: [],
            failures: [],
          });
          expect(yield* savedLogins(machine.home)).toEqual({});
        }).pipe(machine.configured),
      ),
  );

  it.scopedLive(
    "a create that starts after logout removed the login finds no login",
    () =>
      // Given
      Effect.flatMap(makeMachine(), (machine) =>
        Effect.gen(function* () {
          // When
          const result = yield* logOut(machine.provider, () => Effect.void);
          const seen = yield* withCreateMark(machine.provider, readLogins);
          // Then
          expect(result._tag).toBe("LoggedOut");
          expect(seen).toEqual({});
          expect(yield* marks(machine.runtime)).toEqual([]);
        }).pipe(machine.configured),
      ),
  );

  it.scopedLive(
    "creates that start while logout runs either hold it or find no login",
    () =>
      // Given
      Effect.flatMap(makeMachine(), (machine) =>
        Effect.gen(function* () {
          const listing = yield* Deferred.make<void>();
          const listed = yield* Deferred.make<void>();
          const waiting = yield* Deferred.make<void>();
          const provider: Provider = {
            ...machine.provider,
            list: Deferred.succeed(listing, undefined).pipe(
              Effect.zipRight(Deferred.await(listed)),
              Effect.zipRight(machine.provider.list),
            ),
          };
          // A create that reads its login once it is marked, runs `hold`,
          // and reads it again.
          const create = (hold: Effect.Effect<void>) =>
            withCreateMark(
              provider,
              Effect.gen(function* () {
                const first = Object.keys(yield* readLogins);
                yield* hold;
                const second = Object.keys(yield* readLogins);
                return { first, second };
              }),
            );
          const held = (
            marked: Deferred.Deferred<void>,
            release: Deferred.Deferred<void>,
          ) =>
            Deferred.succeed(marked, undefined).pipe(
              Effect.zipRight(Deferred.await(release)),
            );
          const listMarked = yield* Deferred.make<void>();
          const listRelease = yield* Deferred.make<void>();
          const waitMarked = yield* Deferred.make<void>();
          const waitRelease = yield* Deferred.make<void>();
          // When: one create marks while logout lists, one once logout
          // waits, and one starts after logout ends
          const logout = yield* Effect.fork(
            logOut(provider, () => Deferred.succeed(waiting, undefined)),
          );
          yield* Deferred.await(listing);
          const duringList = yield* Effect.fork(
            create(held(listMarked, listRelease)),
          );
          yield* Deferred.await(listMarked);
          yield* Deferred.succeed(listed, undefined);
          yield* Deferred.await(waiting);
          const duringWait = yield* Effect.fork(
            create(held(waitMarked, waitRelease)),
          );
          yield* Deferred.await(waitMarked);
          yield* Deferred.succeed(listRelease, undefined);
          yield* Deferred.succeed(waitRelease, undefined);
          yield* Fiber.join(logout);
          const reads = [
            yield* Fiber.join(duringList),
            yield* Fiber.join(duringWait),
            yield* create(Effect.void),
          ];
          // Then: no create saw its login go while it was marked
          expect(
            reads.filter(
              (read) =>
                read.first.includes("fake") && !read.second.includes("fake"),
            ),
          ).toEqual([]);
          expect(reads[2]).toEqual({ first: [], second: [] });
          expect(yield* savedLogins(machine.home)).toEqual({});
        }).pipe(machine.configured),
      ),
  );

  it.scopedLive(
    "a create mark with no start time holds logout while its process runs",
    () =>
      // Given
      Effect.flatMap(makeMachine(), (machine) =>
        Effect.gen(function* () {
          yield* (yield* FileSystem.FileSystem).writeFileString(
            join(machine.runtime, `fake-creating-${process.pid}-0123abcd`),
            `${process.pid}\n\n`,
          );
          const waiting = yield* Deferred.make<number>();
          // When
          const logout = yield* Effect.fork(
            logOut(machine.provider, (creates) =>
              Deferred.succeed(waiting, creates),
            ),
          );
          const waited = yield* Deferred.await(waiting);
          yield* Fiber.interrupt(logout);
          // Then
          expect(waited).toBe(1);
          expect(yield* savedLogins(machine.home)).toEqual({
            fake: expect.anything(),
          });
        }).pipe(machine.configured),
      ),
  );

  // #75: where process 1 is this user's (root, or some containers), the case
  // cannot happen.
  it.scopedLive.skipIf(ownsPid1())(
    "a create mark whose process id belongs to another user does not hold logout",
    () =>
      // Given
      Effect.flatMap(makeMachine(), (machine) =>
        Effect.gen(function* () {
          yield* (yield* FileSystem.FileSystem).writeFileString(
            join(machine.runtime, "fake-creating-1-0123abcd"),
            "1\n\n",
          );
          const calls = yield* Ref.make(0);
          // When
          const result = yield* logOut(machine.provider, () =>
            Ref.update(calls, (n) => n + 1),
          );
          // Then
          expect(result._tag).toBe("LoggedOut");
          expect(yield* Ref.get(calls)).toBe(0);
        }).pipe(machine.configured),
      ),
  );
});

describe("Login files", () => {
  const fakeTokens = {
    what: "the cached fake tokens",
    names: /^fake-token-[0-9]+\.json$/,
  };

  it.scopedLive(
    "logout removes the files the Provider names as login files and keeps the rest",
    () =>
      // Given
      Effect.flatMap(makeMachine({ loginFiles: [fakeTokens] }), (machine) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          for (const name of [
            "fake-token-1.json",
            "fake-token-2.json",
            "fake-keep.json",
          ]) {
            yield* fs.writeFileString(join(machine.runtime, name), "{}");
          }
          // When
          const result = yield* logOut(machine.provider, () => Effect.void);
          // Then
          expect(result).toMatchObject({ _tag: "LoggedOut", failures: [] });
          expect((yield* fs.readDirectory(machine.runtime)).sort()).toEqual([
            "fake-keep.json",
          ]);
        }).pipe(machine.configured),
      ),
  );

  it.scopedLive(
    "logout names the login files it could not remove and still removes the login",
    () =>
      // Given
      Effect.flatMap(
        makeMachine({
          loginFiles: [fakeTokens],
          runtimeIsFile: true,
        }),
        (machine) =>
          Effect.gen(function* () {
            // When
            const result = yield* logOut(machine.provider, () => Effect.void);
            // Then
            const failures = result._tag === "LoggedOut" ? result.failures : [];
            expect(failures.map((failure) => failure._tag)).toEqual([
              "ScanFailed",
              "LoginFilesKept",
            ]);
            expect(failures[1]).toMatchObject({
              what: "the cached fake tokens",
            });
            expect(yield* savedLogins(machine.home)).toEqual({});
          }).pipe(machine.configured),
      ),
  );
});
