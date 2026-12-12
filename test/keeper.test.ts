import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command, FileSystem } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { it } from "@effect/vitest";
import {
  Chunk,
  ConfigProvider,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Queue,
  Ref,
  Stream,
  TestClock,
} from "effect";
import { afterEach, describe, expect } from "vitest";
import { CliOutput } from "../src/cli-output.ts";
import { callerArgv } from "../src/command-checks.ts";
import { execInSandbox } from "../src/commands/exec.ts";
import {
  LinkDroppedError,
  ProviderError,
  ProviderUnavailableError,
} from "../src/errors.ts";
import { lockOwnerFile } from "../src/file-lock.ts";
import { runHelper } from "../src/helper.ts";
import { runKeeper } from "../src/keeper/keeper.ts";
import { KeeperClient } from "../src/keeper/keeper-client.ts";
import { keeperAnswers } from "../src/keeper/lifecycle.ts";
import { keeperPaths } from "../src/keeper/paths.ts";
import {
  connectKeeper,
  readExecEvents,
  readInfo,
  sendInput,
  sendRequest,
} from "../src/keeper/protocol.ts";
import { lockOwnerText, ownStart } from "../src/process-owner.ts";
import { type ExecEvent, type Provider, Providers } from "../src/provider.ts";
import {
  cleanupEnvs,
  makeEnv,
  makeSandbox,
  runCli,
  trackTempDir,
} from "./support/cli.ts";
import { withCall } from "./support/connection.ts";
import { keeperClientLayers, startKeeper } from "./support/keeper.ts";
import { CapturedOutput } from "./support/output.ts";
import { fakeSandbox, providerEntry } from "./support/providers.ts";
import { folderHolds, untilFile, watchKeepers } from "./support/wait.ts";

const keeperPid = (env: { runtime: string }, name: string) =>
  Number.parseInt(
    readFileSync(join(env.runtime, `fake-${name}.pid`), "utf8").trim(),
    10,
  );

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// The start lock a Keeper killed mid-start leaves: its owner is a pid
// that no longer runs.
const staleStartLock = Effect.fn("keeperTest.staleStartLock")(function* (
  name: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const dead = yield* Effect.scoped(
    Effect.flatMap(Command.start(Command.make("true")), (process) =>
      Effect.as(process.exitCode, process.pid),
    ),
  );
  const lock = (yield* keeperPaths({ provider: "fake", name })).startLock;
  yield* fs.makeDirectory(lock);
  yield* fs.writeFileString(
    lockOwnerFile(lock),
    lockOwnerText({ pid: dead, token: "killed", started: "" }),
  );
});

const runtimeConfig = (env: { runtime: string }) =>
  Effect.withConfigProvider(
    ConfigProvider.fromMap(new Map([["PROOFBOX_RUNTIME_DIR", env.runtime]])),
  );

type SandboxOptions = {
  readonly maxLife?: Duration.Duration;
  readonly desktop?: boolean;
  readonly linkLostReads?: number;
};

// A Keeper for the fake Sandbox `name`, run in this process until it ends.
const fakeKeeper = Effect.fn("keeperTest.fakeKeeper")(function* (
  fake: Provider,
  name: string,
  giveUpAt?: Date,
  listening?: Deferred.Deferred<void>,
) {
  return yield* runKeeper(`fake:${name}`, giveUpAt, listening).pipe(
    Effect.provideService(Providers, new Map([["fake", providerEntry(fake)]])),
    Effect.provide(NodeContext.layer),
  );
});

// A fake Sandbox made at t=0, and a Provider that counts the `get` and
// `extend` calls made to it from the CLI side in `calls`, and the Keeper's
// own reads of the Sandbox over its Connection (the gone-watch) in
// `watched`, each also offered to `watchReads`. The first `linkLostReads`
// gone-watch reads fail link-lost. A command that holds `nap` succeeds
// `napStarted` when its call starts and `napEnded` once the call and its
// process have ended.
const countedSandbox = (
  env: { root: string; runtime: string },
  options: SandboxOptions = {},
) =>
  Effect.gen(function* () {
    const { fake, info } = yield* fakeSandbox(
      env.root,
      Duration.minutes(15),
      options.maxLife ?? Duration.hours(3),
    );
    const calls = { get: 0, extend: 0 };
    const watched = { get: 0, extend: 0 };
    const watchReads = yield* Queue.unbounded<number>();
    const napStarted = yield* Deferred.make<void>();
    const napEnded = yield* Deferred.make<void>();
    const linux = fake.offers.linux;
    const counted: Provider = {
      ...fake,
      offers:
        options.desktop === true && linux !== undefined
          ? {
              linux: {
                ...linux,
                features: new Set([...linux.features, "desktop"]),
              },
            }
          : fake.offers,
      get: (ref) =>
        Effect.suspend(() => {
          calls.get += 1;
          return fake.get(ref);
        }),
      extend: (ref, deadline) =>
        Effect.suspend(() => {
          calls.extend += 1;
          return fake.extend(ref, deadline);
        }),
      connect: (ref) =>
        Effect.map(fake.connect(ref), (connection) => ({
          ...withCall(connection, (argv, options) =>
            callerArgv(argv).includes(nap)
              ? connection.transport
                  .call(argv, options)
                  .pipe(
                    Stream.onStart(Deferred.succeed(napStarted, undefined)),
                    Stream.ensuring(Deferred.succeed(napEnded, undefined)),
                  )
              : connection.transport.call(argv, options),
          ),
          get: Effect.suspend(() => {
            watched.get += 1;
            Queue.unsafeOffer(watchReads, watched.get);
            return watched.get <= (options.linkLostReads ?? 0)
              ? Effect.fail(
                  new ProviderUnavailableError({
                    provider: "fake",
                    reason: "Could not connect to the Sandbox over SSH",
                  }),
                )
              : connection.get;
          }),
          extend: (deadline: Date) =>
            Effect.suspend(() => {
              watched.extend += 1;
              return connection.extend(deadline);
            }),
        })),
    };
    return {
      fake,
      id: `fake:${info.name}`,
      name: info.name,
      calls,
      watched,
      watchReads,
      napStarted,
      napEnded,
      counted,
    };
  });

// A counted fake Sandbox with a Keeper run in this process, and the layers
// a command needs to reach it.
const warmKeeper = (
  env: { root: string; runtime: string },
  options: SandboxOptions = {},
) =>
  Effect.gen(function* () {
    const sandbox = yield* countedSandbox(env, options);
    const layers = yield* startKeeper(sandbox.id, sandbox.counted);
    sandbox.calls.get = 0;
    sandbox.calls.extend = 0;
    return {
      id: sandbox.id,
      name: sandbox.name,
      calls: sandbox.calls,
      watched: sandbox.watched,
      watchReads: sandbox.watchReads,
      napStarted: sandbox.napStarted,
      napEnded: sandbox.napEnded,
      layers,
    };
  });

// A counted fake Sandbox with no Keeper running, and the layers a command
// needs to reach it; `overrides` replace calls of the counted Provider.
const coldSandbox = (
  env: { root: string; runtime: string },
  overrides: Partial<Provider> = {},
) =>
  Effect.map(countedSandbox(env), (sandbox) => ({
    id: sandbox.id,
    name: sandbox.name,
    calls: sandbox.calls,
    layers: keeperClientLayers({ ...sandbox.counted, ...overrides }),
  }));

const capturedOut = Effect.gen(function* () {
  const output = yield* CapturedOutput;
  return Chunk.join(yield* Ref.get(output.out), "");
});

const capturedErr = Effect.gen(function* () {
  const output = yield* CapturedOutput;
  return Chunk.join(yield* Ref.get(output.err), "");
});

// A Keeper socket for fake Sandbox `name` that drops each connection
// before it reads the request, as a Keeper does when its Sandbox is gone.
const droppingKeeper = (name: string) =>
  Effect.gen(function* () {
    const { socket } = yield* keeperPaths({ provider: "fake", name }).pipe(
      Effect.provide(NodeContext.layer),
    );
    yield* Effect.acquireRelease(
      Effect.async<Server>((resume) => {
        const server = createServer((client) => client.destroy());
        server.listen(socket, () => resume(Effect.succeed(server)));
      }),
      (server) =>
        Effect.promise(
          () => new Promise<void>((done) => server.close(() => done())),
        ),
    );
  });

// A Keeper socket for fake Sandbox `name` that reads the request, counts it
// in `requests`, sends `reply` when given, and closes, as a Keeper can when
// it shuts down after it read the request.
const closingKeeper = (name: string, reply?: string) =>
  Effect.gen(function* () {
    const { socket } = yield* keeperPaths({ provider: "fake", name }).pipe(
      Effect.provide(NodeContext.layer),
    );
    const requests = { count: 0 };
    yield* Effect.acquireRelease(
      Effect.async<Server>((resume) => {
        const server = createServer((client) => {
          let pending = "";
          client.on("data", (chunk) => {
            pending += new TextDecoder().decode(chunk);
            if (!pending.includes("\n")) {
              return;
            }
            requests.count += 1;
            if (reply === undefined) {
              client.destroy();
            } else {
              // The fake Keeper sends each reply as given, malformed ones
              // too (closingKeeper's callers send "not json").
              client.end(`${reply}\n`);
            }
          });
        });
        server.listen(socket, () => resume(Effect.succeed(server)));
      }),
      (server) =>
        Effect.promise(
          () => new Promise<void>((done) => server.close(() => done())),
        ),
    );
    return { requests };
  });

// Runs `argv` through the Keeper client and gives its failure.
const keeperExecError = (id: string, argv: ReadonlyArray<string>) =>
  Effect.flatMap(KeeperClient, (client) => client.exec(id, argv)).pipe(
    Effect.flatMap(Stream.runDrain),
    Effect.flip,
  );

// Whether a process whose command line holds `pattern` runs on this machine.
const running = (pattern: string) =>
  Effect.map(
    Command.exitCode(Command.make("pgrep", "-f", pattern)),
    (code) => code === 0,
  );

// A sleep length no other run of these tests uses, so a command left over
// from an earlier run never counts.
const nap = `61.${process.pid}`;

// A helper call `outcome` on a warm desktop Keeper that runs `sleep` for a
// minute, forked once the command runs, with the clock where its 2 min
// limit is next.
const stalledDesktopCall = Effect.fn("keeperTest.stalledDesktopCall")(
  function* (
    env: { root: string; runtime: string },
    outcome: "click" | "build",
    stdin?: Stream.Stream<Uint8Array>,
  ) {
    const keeper = yield* warmKeeper(env, { desktop: true });
    yield* TestClock.adjust(Duration.minutes(10));
    const caller = yield* Effect.fork(
      runHelper(
        keeper.id,
        { feature: "desktop", paths: { linux: "sleep" } },
        [nap],
        {
          outcome,
          ...(stdin === undefined ? {} : { stdin }),
          limit: { _tag: "Act", name: outcome, extra: Duration.zero },
        },
      ).pipe(Effect.provide(keeper.layers), Effect.flip),
    );
    yield* Deferred.await(keeper.napStarted);
    return { keeper, caller };
  },
);

// A fake Sandbox made through the CLI, and a socket open to its Keeper.
const openKeeperSocket = Effect.fn("keeperTest.openKeeperSocket")(function* () {
  const env = makeEnv();
  const id = yield* Effect.tryPromise(() => makeSandbox(env, "fake"));
  const socket = yield* connectKeeper(
    join(env.runtime, `fake-${id.slice("fake:".length)}.sock`),
    "fake",
  );
  return { env, id, socket };
});

describe("Keeper", () => {
  afterEach(cleanupEnvs);

  it("keeper-main with no id exits 1 and says it needs one", () => {
    // Given: none
    // When
    const run = spawnSync(process.execPath, ["src/keeper/keeper-main.ts"], {
      encoding: "utf8",
    });
    // Then
    expect({
      status: run.status,
      named: run.stderr.includes(
        "KeeperIdMissingError: keeper-main needs a Sandbox id: keeper-main <id> [<give-up epoch ms>]",
      ),
    }).toEqual({ status: 1, named: true });
  });

  it("create starts a Keeper", async () => {
    // Given
    const env = makeEnv();
    // When
    const created = await runCli(env, [
      "create",
      "--os",
      "linux",
      "--provider",
      "fake",
    ]);
    const name = created.stdout.trim().slice("fake:".length);
    // Then
    const pidFile = join(env.runtime, `fake-${name}.pid`);
    expect(existsSync(pidFile)).toBe(true);
    expect(alive(keeperPid(env, name))).toBe(true);
  });

  it.live(
    "Ctrl-C on a create whose Keeper already started leaves no Keeper running",
    () =>
      Effect.gen(function* () {
        // Given: a create held after its early Keeper started
        const env = makeEnv();
        const keepers = yield* Effect.promise(() => watchKeepers());
        const hold = join(env.root, "release-create");
        let interrupt = () => {};
        const creating = runCli(
          env,
          ["create", "--os", "linux", "--provider", "fake"],
          {
            set: { PROOFBOX_FAKE_CREATE_HOLD: hold, ...keepers.env },
            onSpawn: (send) => {
              interrupt = send;
            },
          },
        );
        yield* Effect.promise(() =>
          folderHolds(env.root, (names) =>
            names.some((f) => f !== "release-create"),
          ),
        );
        const [name = ""] =
          (yield* (yield* FileSystem.FileSystem).readDirectory(
            env.root,
          )).filter((f) => f !== "release-create");
        const pid = yield* Effect.promise(() => keepers.started());
        // When
        interrupt();
        yield* Effect.promise(() => creating);
        yield* Effect.promise(() => keepers.ended(pid));
        // Then
        expect(yield* running(`keeper-main.ts fake:${name}`)).toBe(false);
      }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.effect(
    "a Keeper started before its Sandbox is made gives up at its limit",
    () =>
      Effect.gen(function* () {
        // Given: a Sandbox with no made mark, the clock at 0
        const env = makeEnv();
        const { fake, info } = yield* fakeSandbox(
          env.root,
          Duration.minutes(5),
          Duration.hours(1),
        );
        // When
        const keeper = yield* Effect.fork(
          fakeKeeper(fake, info.name, new Date(1000)).pipe(runtimeConfig(env)),
        );
        yield* TestClock.adjust(Duration.seconds(1));
        const error = yield* Fiber.join(keeper).pipe(Effect.flip);
        // Then
        expect(error).toMatchObject({
          _tag: "ProviderError",
          reason: "the Sandbox was not made in time; the Keeper gave up",
        });
      }),
  );

  it("exec starts a new Keeper after the old one is killed", async () => {
    // Given
    const env = makeEnv();
    const keepers = await watchKeepers();
    const id = await makeSandbox(env, "fake", [], { set: keepers.env });
    const name = id.slice("fake:".length);
    const oldPid = keeperPid(env, name);
    process.kill(oldPid, "SIGKILL");
    await keepers.ended(oldPid);
    // When
    const result = await runCli(env, ["exec", id, "--", "echo", "back"], {
      set: keepers.env,
    });
    // Then
    expect(result.stdout).toBe("back\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const newPid = keeperPid(env, name);
    expect(newPid).not.toBe(oldPid);
    expect(alive(newPid)).toBe(true);
  });

  it("exec starts a new Keeper when the old socket cannot be reached", async () => {
    // Given: a Sandbox whose Keeper was killed, and a socket path that
    // links to itself, so a connect fails with ELOOP
    const env = makeEnv();
    const keepers = await watchKeepers();
    const id = await makeSandbox(env, "fake", [], { set: keepers.env });
    const name = id.slice("fake:".length);
    const oldPid = keeperPid(env, name);
    process.kill(oldPid, "SIGKILL");
    await keepers.ended(oldPid);
    const socket = join(env.runtime, `fake-${name}.sock`);
    rmSync(socket, { force: true });
    symlinkSync(socket, socket);
    // When
    const result = await runCli(env, ["exec", id, "--", "echo", "back"]);
    // Then
    const newPid = keeperPid(env, name);
    expect({
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
      newKeeper: newPid !== oldPid && alive(newPid),
    }).toEqual({ stdout: "back\n", stderr: "", exitCode: 0, newKeeper: true });
  });

  it("delete stops the Keeper", async () => {
    // Given
    const env = makeEnv();
    const keepers = await watchKeepers();
    const id = await makeSandbox(env, "fake", [], { set: keepers.env });
    const name = id.slice("fake:".length);
    const pid = keeperPid(env, name);
    // When
    await runCli(env, ["delete", id]);
    await keepers.ended(pid);
    // Then
    expect(existsSync(join(env.runtime, `fake-${name}.sock`))).toBe(false);
    expect(existsSync(join(env.runtime, `fake-${name}.pid`))).toBe(false);
  });

  it.live(
    "an exec that exits before its input ends does not break the Keeper",
    () =>
      Effect.gen(function* () {
        // Given
        const { env, id, socket } = yield* openKeeperSocket();
        const log = join(env.runtime, `fake-${id.slice("fake:".length)}.log`);
        // When: `true` exits at once while the Caller keeps writing input;
        // a write that fails, as on EPIPE, fails the test
        yield* sendRequest(socket, "fake", {
          _tag: "Exec",
          argv: ["true"],
          stdin: true,
        });
        yield* untilFile(log, (text) => text?.includes(" exec true ") === true);
        yield* sendInput(socket, "fake", {
          _tag: "Stdin",
          bytes: new TextEncoder().encode("leftover"),
        });
        yield* sendInput(socket, "fake", { _tag: "End" });
        const events = Chunk.toReadonlyArray(
          yield* Stream.runCollect(readExecEvents(socket, "fake")),
        );
        // Then: the exit came back, and the Keeper still serves
        expect(events).toEqual([
          { _tag: "Exit", code: 0, kills: { before: 0, after: 0 } },
        ]);
        const again = yield* Effect.promise(() =>
          runCli(env, ["exec", id, "--", "echo", "still"]),
        );
        expect(again.stdout).toBe("still\n");
        expect(again.exitCode).toBe(0);
      }),
  );

  it.live("a request the Keeper cannot read gets a bad request answer", () =>
    Effect.gen(function* () {
      // Given
      const { socket } = yield* openKeeperSocket();
      // When: the first line is not a request. A malformed line, so the
      // protocol cannot send it.
      socket.write("not json\n");
      const error = yield* Effect.flip(readInfo(socket, "fake"));
      // Then
      expect(error._tag).toBe("BadRequestError");
    }),
  );

  it.live(
    "an exec that exits with a full input Mailbox still drains the client's writes",
    () =>
      Effect.gen(function* () {
        // Given
        const { env, id, socket } = yield* openKeeperSocket();
        // readExecEvents stops at the exit and closes the socket itself;
        // this test checks that the Keeper closes it once the end marker
        // lands, so it counts the lines and waits for the close.
        let lines = 0;
        socket.on("data", (data) => {
          lines += new TextDecoder().decode(data).split("\n").length - 1;
        });
        const closed = Effect.async<void>((resume) => {
          socket.once("close", () => resume(Effect.void));
        });
        // When: the command sleeps 0.2s; the Caller pushes more input than
        // the Mailbox (16) and the process pipe can hold, so an offer is
        // parked when the exec exits; then the end marker follows
        yield* Effect.fork(
          Effect.gen(function* () {
            yield* sendRequest(socket, "fake", {
              _tag: "Exec",
              argv: ["sh", "-c", "sleep 0.2"],
              stdin: true,
            });
            yield* Effect.forEach(
              Array.from({ length: 40 }, () => new Uint8Array(8192).fill(0x61)),
              (bytes) => sendInput(socket, "fake", { _tag: "Stdin", bytes }),
            );
            yield* sendInput(socket, "fake", { _tag: "End" });
          }),
        );
        // Then: the parked offer wakes, the end marker lands, the socket
        // closes
        yield* closed;
        // The one reply is the exit frame — or an EPIPE fail frame when the
        // pipe fills before sleep exits. Either way the socket must close.
        expect(lines).toBe(1);
        const again = yield* Effect.promise(() =>
          runCli(env, ["exec", id, "--", "echo", "still"]),
        );
        expect(again.stdout).toBe("still\n");
        expect(again.exitCode).toBe(0);
      }),
  );

  it.live("a client that disconnects mid-exec does not break the Keeper", () =>
    Effect.gen(function* () {
      // Given
      const { env, id, socket } = yield* openKeeperSocket();
      const started = join(env.root, "started");
      const log = join(env.runtime, `fake-${id.slice("fake:".length)}.log`);
      // When: a client starts a long exec and disappears
      yield* sendRequest(socket, "fake", {
        _tag: "Exec",
        argv: ["sh", "-c", `touch '${started}'; sleep 30`],
        stdin: false,
      });
      yield* untilFile(started, (text) => text !== undefined);
      socket.destroy();
      yield* untilFile(log, (text) => text?.includes(" exec sh ") === true);
      // Then: the Keeper still serves
      const again = yield* Effect.promise(() =>
        runCli(env, ["exec", id, "--", "echo", "still"]),
      );
      expect(again.stdout).toBe("still\n");
      expect(again.exitCode).toBe(0);
    }),
  );

  it("test cleanup kills a Keeper still running before it removes its runtime folder", async () => {
    // Given: a Sandbox whose Keeper still runs, with its Sandbox folder
    // outside the env, so the Keeper cannot see its Sandbox go and only
    // cleanup can end it
    const env = makeEnv();
    const root = mkdtempSync(join(tmpdir(), "proofbox-fake-"));
    const keepers = await watchKeepers();
    const id = await makeSandbox(env, "fake", [], {
      set: { ...keepers.env, PROOFBOX_FAKE_ROOT: root },
    });
    const pid = keeperPid(env, id.slice("fake:".length));
    // When
    await cleanupEnvs();
    trackTempDir(root);
    await keepers.ended(pid);
    // Then
    expect(existsSync(env.runtime)).toBe(false);
  });

  it("the Keeper stops when its Deadline passes", async () => {
    // Given: a Sandbox with the default idle, so its Keeper starts long
    // before the Deadline
    const env = makeEnv();
    const keepers = await watchKeepers();
    const name = (
      await makeSandbox(env, "fake", [], { set: keepers.env })
    ).slice("fake:".length);
    const pid = keeperPid(env, name);
    // When: the Deadline passes. Write a temp file and rename it, like the
    // fake does, so the Keeper never reads a half-written Deadline file.
    const deadlineFile = join(env.root, name, "deadline");
    writeFileSync(
      `${deadlineFile}.tmp`,
      `${Math.floor((Date.now() - 1000) / 1000)}\n`,
    );
    renameSync(`${deadlineFile}.tmp`, deadlineFile);
    await keepers.ended(pid);
    // Then
    expect(existsSync(join(env.runtime, `fake-${name}.sock`))).toBe(false);
    expect(existsSync(join(env.runtime, `fake-${name}.pid`))).toBe(false);
  });

  it.effect(
    "the Keeper fails with ProviderError and leaves no temp file when it cannot write its pid file",
    () =>
      Effect.gen(function* () {
        // Given: a Sandbox, and a folder where the Keeper's pid file goes
        const env = makeEnv();
        const { fake, info } = yield* fakeSandbox(
          env.root,
          Duration.minutes(5),
          Duration.hours(1),
        );
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(join(env.runtime, `fake-${info.name}.pid`));
        // When
        const error = yield* fakeKeeper(fake, info.name).pipe(
          runtimeConfig(env),
          Effect.flip,
        );
        // Then
        expect(error).toMatchObject({
          _tag: "ProviderError",
          provider: "fake",
          reason: expect.stringContaining("EISDIR"),
        });
        expect(
          (yield* fs.readDirectory(env.runtime)).filter((file) =>
            file.endsWith(".tmp"),
          ),
        ).toEqual([]);
      }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scopedLive(
    "a second Keeper started at once leaves the first one's socket and pid file",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given: a Sandbox
        const { fake, info } = yield* fakeSandbox(
          env.root,
          Duration.minutes(5),
          Duration.hours(1),
        );
        const keeper = fakeKeeper(fake, info.name);
        // When: two Keepers start together, and the one that lost ends
        const first = yield* Effect.forkScoped(keeper);
        const second = yield* Effect.forkScoped(keeper);
        yield* Effect.race(Fiber.await(first), Fiber.await(second));
        // Then
        const fs = yield* FileSystem.FileSystem;
        expect([
          yield* fs.exists(join(env.runtime, `fake-${info.name}.sock`)),
          yield* fs.exists(join(env.runtime, `fake-${info.name}.pid`)),
        ]).toEqual([true, true]);
      }).pipe(Effect.provide(NodeContext.layer), runtimeConfig(env));
    },
  );

  it.scopedLive(
    "a Keeper takes over a start lock that a killed Keeper left",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given: a Sandbox, and the start lock of a Keeper killed mid-start
        const { fake, info } = yield* fakeSandbox(
          env.root,
          Duration.minutes(5),
          Duration.hours(1),
        );
        yield* staleStartLock(info.name);
        const socket = join(env.runtime, `fake-${info.name}.sock`);
        const listening = yield* Deferred.make<void>();
        // When
        yield* Effect.forkScoped(
          fakeKeeper(fake, info.name, undefined, listening),
        );
        yield* Deferred.await(listening);
        // Then
        expect(yield* (yield* FileSystem.FileSystem).exists(socket)).toBe(true);
      }).pipe(Effect.provide(NodeContext.layer), runtimeConfig(env));
    },
  );

  it.scopedLive(
    "two Keepers that take over one stale start lock leave one Keeper's socket and pid file",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given: a Sandbox, and the start lock of a Keeper killed mid-start
        const { fake, info } = yield* fakeSandbox(
          env.root,
          Duration.minutes(5),
          Duration.hours(1),
        );
        yield* staleStartLock(info.name);
        const keeper = fakeKeeper(fake, info.name);
        // When: two Keepers start together, and the one that lost ends
        const first = yield* Effect.forkScoped(keeper);
        const second = yield* Effect.forkScoped(keeper);
        yield* Effect.race(Fiber.await(first), Fiber.await(second));
        // Then
        const fs = yield* FileSystem.FileSystem;
        expect([
          yield* fs.exists(join(env.runtime, `fake-${info.name}.sock`)),
          yield* fs.exists(join(env.runtime, `fake-${info.name}.pid`)),
        ]).toEqual([true, true]);
      }).pipe(Effect.provide(NodeContext.layer), runtimeConfig(env));
    },
  );

  it.scopedLive(
    "a Keeper takes over a start lock whose pid another process now runs",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given: a Sandbox, and a start lock whose pid is this process,
        // which started at another time than the owner did
        const { fake, info } = yield* fakeSandbox(
          env.root,
          Duration.minutes(5),
          Duration.hours(1),
        );
        const fs = yield* FileSystem.FileSystem;
        const lock = (yield* keeperPaths({ provider: "fake", name: info.name }))
          .startLock;
        yield* fs.makeDirectory(lock);
        yield* fs.writeFileString(
          lockOwnerFile(lock),
          lockOwnerText({
            pid: process.pid,
            token: "reused",
            started: "Thu Jan  1 00:00:00 1970",
          }),
        );
        const socket = join(env.runtime, `fake-${info.name}.sock`);
        const listening = yield* Deferred.make<void>();
        // When
        yield* Effect.forkScoped(
          fakeKeeper(fake, info.name, undefined, listening),
        );
        yield* Deferred.await(listening);
        // Then
        expect(yield* fs.exists(socket)).toBe(true);
      }).pipe(Effect.provide(NodeContext.layer), runtimeConfig(env));
    },
  );

  it.scopedLive("a Keeper never takes over a live start lock", () => {
    const env = makeEnv();
    return Effect.gen(function* () {
      // Given: a Sandbox, and the start lock of a Keeper that still runs
      const { fake, info } = yield* fakeSandbox(
        env.root,
        Duration.minutes(5),
        Duration.hours(1),
      );
      const fs = yield* FileSystem.FileSystem;
      const lock = (yield* keeperPaths({ provider: "fake", name: info.name }))
        .startLock;
      const live = lockOwnerText({
        pid: process.pid,
        token: "live",
        started: "",
      });
      yield* fs.makeDirectory(lock);
      yield* fs.writeFileString(lockOwnerFile(lock), live);
      // When
      const error = yield* fakeKeeper(fake, info.name).pipe(Effect.flip);
      const owner = yield* fs.readFileString(lockOwnerFile(lock));
      // Then
      expect({ error, owner }).toMatchObject({
        error: {
          _tag: "ProviderError",
          reason: `another Keeper of this Sandbox is still starting; delete ${lock} if it is stale`,
        },
        owner: live,
      });
    }).pipe(Effect.provide(NodeContext.layer), runtimeConfig(env));
  });

  it.scopedLive(
    "a start lock that cannot be read gives the file error, not a busy Keeper",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given: a Sandbox, and a plain file where its start lock goes
        const { fake, info } = yield* fakeSandbox(
          env.root,
          Duration.minutes(5),
          Duration.hours(1),
        );
        const fs = yield* FileSystem.FileSystem;
        const lock = (yield* keeperPaths({ provider: "fake", name: info.name }))
          .startLock;
        yield* fs.writeFileString(lock, "");
        // When
        const error = yield* fakeKeeper(fake, info.name).pipe(Effect.flip);
        // Then
        expect(error).toMatchObject({
          _tag: "ProviderError",
          provider: "fake",
          reason: expect.stringContaining("ENOTDIR"),
        });
      }).pipe(Effect.provide(NodeContext.layer), runtimeConfig(env));
    },
  );

  it.scoped(
    "the pid file names the Keeper and its start time once its socket exists",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given: a Sandbox and its Keeper starting in this process
        const fs = yield* FileSystem.FileSystem;
        const { fake, info } = yield* fakeSandbox(
          env.root,
          Duration.minutes(5),
          Duration.hours(1),
        );
        const socket = join(env.runtime, `fake-${info.name}.sock`);
        const listening = yield* Deferred.make<void>();
        yield* Effect.forkScoped(
          fakeKeeper(fake, info.name, undefined, listening),
        );
        // When: the socket listens, the pid file is read at once
        yield* Deferred.await(listening);
        const text = (yield* fs.exists(socket))
          ? yield* fs.readFileString(join(env.runtime, `fake-${info.name}.pid`))
          : undefined;
        // Then
        const started = yield* ownStart;
        expect({ text, known: started !== "" }).toEqual({
          text: `${process.pid}\n${started}\n`,
          known: true,
        });
      }).pipe(Effect.provide(NodeContext.layer), runtimeConfig(env));
    },
  );

  it.scoped(
    "a command through a warm Keeper asks the Provider nothing from the CLI",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given
        const keeper = yield* warmKeeper(env);
        // When
        const out = yield* execInSandbox(keeper.id, [
          "sh",
          "-c",
          "echo hi",
        ]).pipe(
          Effect.zipRight(capturedOut),
          Effect.zip(Effect.flatMap(CliOutput, (output) => output.exitCode)),
          Effect.provide(keeper.layers),
        );
        // Then
        expect(out).toEqual(["hi\n", 0]);
        expect(keeper.calls).toEqual({ get: 0, extend: 0 });
      }).pipe(runtimeConfig(env));
    },
  );

  it.scoped(
    "a command through a warm Keeper gives back its memory-kill counts unchanged",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given: a Sandbox that has seen 2 memory kills
        const sandbox = yield* countedSandbox(env);
        yield* (yield* FileSystem.FileSystem).writeFileString(
          join(env.root, sandbox.name, "memory-kills"),
          "2\n",
        );
        const layers = yield* startKeeper(sandbox.id, sandbox.counted);
        // When: 3 more happen while the command runs
        const events = yield* Effect.flatMap(KeeperClient, (client) =>
          Effect.flatMap(
            client.exec(sandbox.id, ["sh", "-c", "echo 5 > ../memory-kills"]),
            (stream) => Stream.runCollect(stream),
          ),
        ).pipe(Effect.provide(layers));
        // Then
        expect(Chunk.toReadonlyArray(events).at(-1)).toEqual({
          _tag: "Exit",
          code: 0,
          kills: { before: 2, after: 5 },
        });
      }).pipe(Effect.provide(NodeContext.layer), runtimeConfig(env));
    },
  );

  it("a command through the Keeper never pushes the Deadline past Max life", async () => {
    // Given: a Sandbox whose Max life comes before its idle time
    const env = makeEnv();
    const name = (
      await makeSandbox(env, "fake", ["--idle", "15m", "--max-life", "5m"])
    ).slice("fake:".length);
    // When
    const result = await runCli(env, ["exec", `fake:${name}`, "--", "true"]);
    // Then: the pushed Deadline is Max life, within the Sandbox clock's
    // whole second
    const dir = join(env.root, name);
    const maxLife = Math.floor(
      new Date(
        JSON.parse(readFileSync(join(dir, "sandbox.json"), "utf8")).maxLifeAt,
      ).getTime() / 1000,
    );
    const deadline = Number(readFileSync(join(dir, "deadline"), "utf8"));
    expect({
      exitCode: result.exitCode,
      atMaxLife: deadline <= maxLife && deadline >= maxLife - 2,
    }).toEqual({ exitCode: 0, atMaxLife: true });
  });

  it.scoped(
    "a Sandbox gone under a warm Keeper fails with the same message",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given
        const keeper = yield* warmKeeper(env);
        yield* (yield* FileSystem.FileSystem).remove(
          join(env.root, keeper.name),
          { recursive: true },
        );
        // When
        const error = yield* execInSandbox(keeper.id, ["true"]).pipe(
          Effect.provide(keeper.layers),
          Effect.flip,
        );
        // Then
        expect(error.message).toBe(
          `Sandbox ${keeper.id} is gone. Make a new one: proofbox create`,
        );
      }).pipe(Effect.provide(NodeContext.layer), runtimeConfig(env));
    },
  );

  it.scoped(
    "the gone-watch first reads the Sandbox one interval after the Keeper serves",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given
        const keeper = yield* warmKeeper(env);
        const before = keeper.watched.get;
        // When
        yield* TestClock.adjust(Duration.seconds(2));
        yield* Queue.take(keeper.watchReads);
        // Then
        expect([before, keeper.watched.get]).toEqual([0, 1]);
      }).pipe(runtimeConfig(env));
    },
  );

  it.scoped(
    "a gone-watch read that fails link-lost does not end the Keeper, and the next exec runs",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given: a warm Keeper whose first gone-watch read fails link-lost
        const keeper = yield* warmKeeper(env, { linkLostReads: 1 });
        const { socket } = yield* keeperPaths({
          provider: "fake",
          name: keeper.name,
        }).pipe(Effect.provide(NodeContext.layer));
        // When: the failed read, then the next one, which only a Keeper
        // that kept watching makes
        yield* TestClock.adjust(Duration.seconds(2));
        yield* Queue.take(keeper.watchReads);
        yield* TestClock.adjust(Duration.seconds(2));
        yield* Queue.take(keeper.watchReads);
        // Then: the Keeper still answers (checked first, as a client with no
        // Keeper would wait to start one), and it runs the next exec
        expect(yield* keeperAnswers(socket)).toBe(true);
        const out = yield* execInSandbox(keeper.id, [
          "sh",
          "-c",
          "echo hi",
        ]).pipe(
          Effect.zipRight(capturedOut),
          Effect.zip(Effect.flatMap(CliOutput, (output) => output.exitCode)),
          Effect.provide(keeper.layers),
        );
        expect({ out, calls: keeper.calls }).toEqual({
          out: ["hi\n", 0],
          calls: { get: 0, extend: 0 },
        });
      }).pipe(runtimeConfig(env));
    },
  );

  it.scoped(
    "a command with no Keeper on a gone Sandbox fails at once with the gone message",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given
        const sandbox = yield* coldSandbox(env);
        yield* (yield* FileSystem.FileSystem).remove(
          join(env.root, sandbox.name),
          { recursive: true },
        );
        // When
        const [error, err] = yield* keeperExecError(sandbox.id, ["true"]).pipe(
          Effect.zip(capturedErr),
          Effect.provide(sandbox.layers),
        );
        // Then
        expect({ message: error.message, err }).toEqual({
          message: `Sandbox fake:${sandbox.name} is gone. Make a new one: proofbox create`,
          err: "",
        });
      }).pipe(Effect.provide(NodeContext.layer), runtimeConfig(env));
    },
  );

  it.scoped(
    "Sandbox info with no Keeper on a gone Sandbox fails with the gone message",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given
        const sandbox = yield* coldSandbox(env);
        yield* (yield* FileSystem.FileSystem).remove(
          join(env.root, sandbox.name),
          { recursive: true },
        );
        // When
        const error = yield* Effect.flatMap(KeeperClient, (client) =>
          client.info(sandbox.id),
        ).pipe(Effect.flip, Effect.provide(sandbox.layers));
        // Then
        expect(error.message).toBe(
          `Sandbox fake:${sandbox.name} is gone. Make a new one: proofbox create`,
        );
      }).pipe(Effect.provide(NodeContext.layer), runtimeConfig(env));
    },
  );

  it.scoped(
    "a command with no Keeper fails with the Provider's message when the Provider cannot be reached",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given
        const sandbox = yield* coldSandbox(env, {
          get: () =>
            Effect.fail(
              new ProviderUnavailableError({
                provider: "fake",
                reason: "fake Provider did not answer",
              }),
            ),
        });
        // When
        const [error, err] = yield* keeperExecError(sandbox.id, ["true"]).pipe(
          Effect.zip(capturedErr),
          Effect.provide(sandbox.layers),
        );
        // Then
        expect({ message: error.message, err }).toEqual({
          message: "fake Provider did not answer",
          err: "",
        });
      }).pipe(runtimeConfig(env));
    },
  );

  it.scoped(
    "a command with no Keeper on an unfinished Sandbox fails with the gone message",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given
        const sandbox = yield* coldSandbox(env);
        yield* (yield* FileSystem.FileSystem).remove(
          join(env.root, sandbox.name, "sandbox.json"),
        );
        // When
        const error = yield* keeperExecError(sandbox.id, ["true"]).pipe(
          Effect.provide(sandbox.layers),
        );
        // Then
        expect(error.message).toBe(
          `Sandbox fake:${sandbox.name} is gone. Make a new one: proofbox create`,
        );
      }).pipe(Effect.provide(NodeContext.layer), runtimeConfig(env));
    },
  );

  it.scoped(
    "a command through a Keeper that drops it on a gone Sandbox fails with the gone message",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given
        const sandbox = yield* coldSandbox(env);
        yield* droppingKeeper(sandbox.name);
        yield* (yield* FileSystem.FileSystem).remove(
          join(env.root, sandbox.name),
          { recursive: true },
        );
        // When
        const error = yield* keeperExecError(sandbox.id, ["true"]).pipe(
          Effect.provide(sandbox.layers),
        );
        // Then
        expect(error.message).toBe(
          `Sandbox fake:${sandbox.name} is gone. Make a new one: proofbox create`,
        );
      }).pipe(Effect.provide(NodeContext.layer), runtimeConfig(env));
    },
  );

  it.scoped(
    "Sandbox info through a Keeper that drops the request reads the Provider",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given
        const sandbox = yield* coldSandbox(env);
        yield* droppingKeeper(sandbox.name);
        // When
        const info = yield* Effect.flatMap(KeeperClient, (client) =>
          client.info(sandbox.id),
        ).pipe(Effect.provide(sandbox.layers));
        // Then
        expect({ name: info.name, get: sandbox.calls.get }).toEqual({
          name: sandbox.name,
          get: 1,
        });
      }).pipe(runtimeConfig(env));
    },
  );

  it.scoped(
    "a command through a Keeper that closes after it reads the request on a gone Sandbox fails with the gone message",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given
        const sandbox = yield* coldSandbox(env);
        yield* closingKeeper(sandbox.name);
        yield* (yield* FileSystem.FileSystem).remove(
          join(env.root, sandbox.name),
          { recursive: true },
        );
        // When
        const error = yield* keeperExecError(sandbox.id, ["true"]).pipe(
          Effect.provide(sandbox.layers),
        );
        // Then
        expect(error.message).toBe(
          `Sandbox fake:${sandbox.name} is gone. Make a new one: proofbox create`,
        );
      }).pipe(Effect.provide(NodeContext.layer), runtimeConfig(env));
    },
  );

  it.scoped(
    "a command through a Keeper that closes after it reads the request keeps its error and is not sent again",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given: the Sandbox stays
        const sandbox = yield* coldSandbox(env);
        const { requests } = yield* closingKeeper(sandbox.name);
        // When
        const error = yield* keeperExecError(sandbox.id, ["true"]).pipe(
          Effect.provide(sandbox.layers),
        );
        // Then
        expect({
          message: error.message,
          requests: requests.count,
          get: sandbox.calls.get,
        }).toEqual({
          message:
            "Provider fake failed: Keeper closed the connection before the command exited",
          requests: 1,
          get: 1,
        });
      }).pipe(runtimeConfig(env));
    },
  );

  it.scoped(
    "a command through a Keeper that closes after it reads the request keeps its error when the Provider cannot be reached",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given
        const sandbox = yield* coldSandbox(env, {
          get: () =>
            Effect.fail(
              new ProviderUnavailableError({
                provider: "fake",
                reason: "fake Provider did not answer",
              }),
            ),
        });
        yield* closingKeeper(sandbox.name);
        // When
        const error = yield* keeperExecError(sandbox.id, ["true"]).pipe(
          Effect.provide(sandbox.layers),
        );
        // Then
        expect(error.message).toBe(
          "Provider fake failed: Keeper closed the connection before the command exited",
        );
      }).pipe(runtimeConfig(env));
    },
  );

  it.scoped(
    "a fail frame from the Keeper shows as it is, with no Provider check",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given
        const sandbox = yield* coldSandbox(env);
        yield* closingKeeper(sandbox.name, '{"fail":"fake Keeper failed"}');
        yield* (yield* FileSystem.FileSystem).remove(
          join(env.root, sandbox.name),
          { recursive: true },
        );
        // When
        const error = yield* keeperExecError(sandbox.id, ["true"]).pipe(
          Effect.provide(sandbox.layers),
        );
        // Then
        expect({ message: error.message, get: sandbox.calls.get }).toEqual({
          message: "Provider fake failed: fake Keeper failed",
          get: 0,
        });
      }).pipe(Effect.provide(NodeContext.layer), runtimeConfig(env));
    },
  );

  it.scoped(
    "a command through a Keeper that sends a line that does not decode fails with the decode error",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given
        const sandbox = yield* coldSandbox(env);
        yield* closingKeeper(sandbox.name, "not json");
        // When
        const error = yield* keeperExecError(sandbox.id, ["true"]).pipe(
          Effect.provide(sandbox.layers),
        );
        // Then
        expect({ message: error.message, get: sandbox.calls.get }).toEqual({
          message: `Provider fake failed: Unexpected token 'o', "not json" is not valid JSON`,
          get: 0,
        });
      }).pipe(runtimeConfig(env));
    },
  );

  it.scoped(
    "Sandbox info through a Keeper that closes after it reads the request on a gone Sandbox fails with the gone message",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given
        const sandbox = yield* coldSandbox(env);
        yield* closingKeeper(sandbox.name);
        yield* (yield* FileSystem.FileSystem).remove(
          join(env.root, sandbox.name),
          { recursive: true },
        );
        // When
        const error = yield* Effect.flatMap(KeeperClient, (client) =>
          client.info(sandbox.id),
        ).pipe(Effect.flip, Effect.provide(sandbox.layers));
        // Then
        expect(error.message).toBe(
          `Sandbox fake:${sandbox.name} is gone. Make a new one: proofbox create`,
        );
      }).pipe(Effect.provide(NodeContext.layer), runtimeConfig(env));
    },
  );

  it.scoped(
    "Sandbox info through a Keeper that closes after it reads the request reads the Provider",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given: the Sandbox stays
        const sandbox = yield* coldSandbox(env);
        yield* closingKeeper(sandbox.name);
        // When
        const info = yield* Effect.flatMap(KeeperClient, (client) =>
          client.info(sandbox.id),
        ).pipe(Effect.provide(sandbox.layers));
        // Then
        expect({ name: info.name, get: sandbox.calls.get }).toEqual({
          name: sandbox.name,
          get: 1,
        });
      }).pipe(runtimeConfig(env));
    },
  );

  it.scoped(
    "Sandbox info through a Keeper that closes after it reads the request keeps its error when the Provider cannot be reached",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given
        const sandbox = yield* coldSandbox(env, {
          get: () =>
            Effect.fail(
              new ProviderUnavailableError({
                provider: "fake",
                reason: "fake Provider did not answer",
              }),
            ),
        });
        yield* closingKeeper(sandbox.name);
        // When
        const error = yield* Effect.flatMap(KeeperClient, (client) =>
          client.info(sandbox.id),
        ).pipe(Effect.flip, Effect.provide(sandbox.layers));
        // Then
        expect(error.message).toBe(
          "Provider fake failed: Keeper closed the connection before it answered",
        );
      }).pipe(runtimeConfig(env));
    },
  );

  it.scoped(
    "Sandbox info through a Keeper that sends a line that does not decode fails with the decode error",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given
        const sandbox = yield* coldSandbox(env);
        yield* closingKeeper(sandbox.name, "not json");
        // When
        const error = yield* Effect.flatMap(KeeperClient, (client) =>
          client.info(sandbox.id),
        ).pipe(Effect.flip, Effect.provide(sandbox.layers));
        // Then
        expect(error.message).toBe(
          `Provider fake failed: Unexpected token 'o', "not json" is not valid JSON`,
        );
      }).pipe(runtimeConfig(env));
    },
  );

  it.scoped(
    "stop leaves a process that is not a Keeper alone and removes the Keeper files",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given: a pid file that names a running process with a start time
        // it never had
        const sandbox = yield* coldSandbox(env);
        const fs = yield* FileSystem.FileSystem;
        const { pid } = yield* Command.start(Command.make("sleep", "30"));
        const pidFile = join(env.runtime, `fake-${sandbox.name}.pid`);
        const socketFile = join(env.runtime, `fake-${sandbox.name}.sock`);
        yield* fs.writeFileString(
          pidFile,
          `${pid}\nThu Jan  1 00:00:00 1970\n`,
        );
        yield* fs.writeFileString(socketFile, "");
        // When
        yield* Effect.flatMap(KeeperClient, (client) =>
          client.stop(sandbox.id),
        ).pipe(Effect.provide(sandbox.layers));
        // Then
        expect({
          alive: alive(pid),
          pid: yield* fs.exists(pidFile),
          socket: yield* fs.exists(socketFile),
        }).toEqual({ alive: true, pid: false, socket: false });
      }).pipe(Effect.provide(NodeContext.layer), runtimeConfig(env));
    },
  );

  it.scoped("stop ends the process a pid file with no start line names", () => {
    const env = makeEnv();
    return Effect.gen(function* () {
      // Given: a pid file an older proofbox wrote, with no start line,
      // that names a running process; it outlives the test's time limit
      // unless stop ends it
      const sandbox = yield* coldSandbox(env);
      const result = yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const child = yield* Command.start(Command.make("sleep", "120"));
        const pidFile = join(env.runtime, `fake-${sandbox.name}.pid`);
        const socketFile = join(env.runtime, `fake-${sandbox.name}.sock`);
        yield* fs.writeFileString(pidFile, `${child.pid}\n`);
        yield* fs.writeFileString(socketFile, "");
        // When
        yield* Effect.flatMap(KeeperClient, (client) =>
          client.stop(sandbox.id),
        );
        const exited = Exit.isExit(yield* Effect.exit(child.exitCode));
        return {
          exited,
          pid: yield* fs.exists(pidFile),
          socket: yield* fs.exists(socketFile),
        };
      }).pipe(Effect.provide(sandbox.layers));
      // Then
      expect(result).toEqual({ exited: true, pid: false, socket: false });
    }).pipe(runtimeConfig(env));
  });

  it.scoped(
    "a Pixel helper through a warm Keeper asks the Provider nothing from the CLI",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given: a desktop Sandbox whose helper is `echo`
        const keeper = yield* warmKeeper(env, { desktop: true });
        yield* TestClock.adjust(Duration.minutes(10));
        // When
        const result = yield* runHelper(
          keeper.id,
          { feature: "desktop", paths: { linux: "echo" } },
          ["clicked"],
          {
            outcome: "click",
            limit: { _tag: "Act", name: "click", extra: Duration.zero },
          },
        ).pipe(Effect.provide(keeper.layers));
        // Then
        expect(new TextDecoder().decode(result.stdout)).toBe("clicked\n");
        expect(keeper.calls).toEqual({ get: 0, extend: 0 });
      }).pipe(runtimeConfig(env));
    },
  );

  it.scoped(
    "a Caller who leaves ends the command and its Deadline push",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given: a command that runs for a minute through a warm Keeper
        const keeper = yield* warmKeeper(env);
        yield* TestClock.adjust(Duration.minutes(10));
        const caller = yield* Effect.fork(
          Effect.scoped(
            Effect.flatMap(KeeperClient, (client) =>
              Effect.flatMap(client.exec(keeper.id, ["sleep", nap]), (events) =>
                Stream.runDrain(events),
              ),
            ),
          ).pipe(Effect.provide(keeper.layers)),
        );
        yield* Deferred.await(keeper.napStarted);
        // When: the Caller leaves, as Ctrl-C does
        yield* Fiber.interrupt(caller);
        yield* Deferred.await(keeper.napEnded);
        yield* TestClock.adjust(Duration.minutes(14));
        // Then
        expect({
          extends: keeper.watched.extend,
          running: yield* running(`sleep ${nap}`),
        }).toEqual({ extends: 0, running: false });
      }).pipe(Effect.provide(NodeContext.layer), runtimeConfig(env));
    },
  );

  it.scoped("a Caller who gives up ends the command in the Keeper", () => {
    const env = makeEnv();
    return Effect.gen(function* () {
      // Given: a helper call that runs for a minute through a warm Keeper
      const { keeper, caller } = yield* stalledDesktopCall(env, "click");
      // When: its time limit passes
      yield* TestClock.adjust(Duration.seconds(121));
      yield* Fiber.join(caller);
      yield* Deferred.await(keeper.napEnded);
      // Then
      expect(yield* running(`sleep ${nap}`)).toBe(false);
    }).pipe(Effect.provide(NodeContext.layer), runtimeConfig(env));
  });
  it.scoped(
    "a Caller who gives up after its input ends is logged as gave up",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given: a helper call whose input is sent whole, then runs a minute
        const { keeper, caller } = yield* stalledDesktopCall(
          env,
          "build",
          Stream.make(new TextEncoder().encode("script\n")),
        );
        // When: its time limit passes
        yield* TestClock.adjust(Duration.seconds(121));
        yield* Fiber.join(caller);
        const log = join(env.runtime, `fake-${keeper.name}.log`);
        yield* untilFile(log, (text) => text?.includes("exec sleep") === true);
        // Then
        expect(
          yield* (yield* FileSystem.FileSystem).readFileString(log),
        ).toMatch(/ exec sleep .* gave up\n$/);
      }).pipe(Effect.provide(NodeContext.layer), runtimeConfig(env));
    },
  );

  it.scoped("a failed command logs its error kind, not its text", () => {
    const env = makeEnv();
    return Effect.gen(function* () {
      // Given: a Provider whose exec fails with the command line in its text
      const { fake, info } = yield* fakeSandbox(
        env.root,
        Duration.minutes(15),
        Duration.hours(3),
      );
      const failing: Provider = {
        ...fake,
        connect: (ref) =>
          Effect.map(fake.connect(ref), (connection) =>
            withCall(connection, () =>
              Stream.fail(
                new ProviderError({
                  provider: "fake",
                  reason: "spawn ENOENT (docker exec sh -c echo tok-2718)",
                }),
              ),
            ),
          ),
      };
      const id = `fake:${info.name}`;
      const layers = yield* startKeeper(id, failing);
      // When
      yield* execInSandbox(id, ["echo", "tok-2718"]).pipe(
        Effect.provide(layers),
        Effect.ignore,
      );
      // Then
      const log = yield* (yield* FileSystem.FileSystem).readFileString(
        join(env.runtime, `fake-${info.name}.log`),
      );
      expect({
        ended: log.trimEnd().split(" ").slice(-2).join(" "),
        secret: log.includes("tok-2718"),
      }).toEqual({ ended: "error: ProviderError", secret: false });
    }).pipe(Effect.provide(NodeContext.layer), runtimeConfig(env));
  });

  it.scoped(
    "a command cut off by a dropped link reaches the Caller as a dropped link",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        // Given: a Provider whose exec loses its link mid-command
        const { fake, info } = yield* fakeSandbox(
          env.root,
          Duration.minutes(15),
          Duration.hours(3),
        );
        const dropping: Provider = {
          ...fake,
          connect: (ref) =>
            Effect.map(fake.connect(ref), (connection) =>
              withCall(connection, () =>
                Stream.fail(
                  new LinkDroppedError({
                    reason: "the ssh link dropped mid-command",
                  }),
                ),
              ),
            ),
        };
        const id = `fake:${info.name}`;
        const layers = yield* startKeeper(id, dropping);
        // When
        const error = yield* execInSandbox(id, ["true"]).pipe(
          Effect.provide(layers),
          Effect.flip,
        );
        // Then
        const log = yield* (yield* FileSystem.FileSystem).readFileString(
          join(env.runtime, `fake-${info.name}.log`),
        );
        expect({
          tag: error._tag,
          message: error.message,
          ended: log.trimEnd().split(" ").slice(-2).join(" "),
        }).toEqual({
          tag: "LinkDroppedError",
          message: "the ssh link dropped mid-command",
          ended: "error: LinkDroppedError",
        });
      }).pipe(Effect.provide(NodeContext.layer), runtimeConfig(env));
    },
  );

  it.scoped("the Keeper writes one log line per request", () => {
    const env = makeEnv();
    return Effect.gen(function* () {
      // Given
      const keeper = yield* warmKeeper(env);
      yield* TestClock.adjust(Duration.minutes(10));
      // When
      yield* execInSandbox(keeper.id, ["echo", "hi"]).pipe(
        Effect.provide(keeper.layers),
      );
      // Then
      expect(
        yield* (yield* FileSystem.FileSystem).readFileString(
          join(env.runtime, `fake-${keeper.name}.log`),
        ),
      ).toBe(
        "1970-01-01T00:10:00Z info - out=0 err=0 exit=- first=- took=0.0s done\n1970-01-01T00:10:00Z exec sh out=3 err=0 exit=0 first=0.0s took=0.0s done\n",
      );
    }).pipe(Effect.provide(NodeContext.layer), runtimeConfig(env));
  });

  // The Keeper log of one exec whose events the Provider scripts;
  // "pause" stands for 5 s of the command running, and says when it
  // starts.
  const scriptedExecLog = (
    env: ReturnType<typeof makeEnv>,
    events: ReadonlyArray<ExecEvent | "pause">,
  ) =>
    Effect.gen(function* () {
      const { fake, info } = yield* fakeSandbox(
        env.root,
        Duration.minutes(15),
        Duration.hours(3),
      );
      const paused = yield* Deferred.make<void>();
      const scripted: Provider = {
        ...fake,
        connect: (ref) =>
          Effect.map(fake.connect(ref), (connection) =>
            withCall(connection, () =>
              Stream.fromIterable(events).pipe(
                Stream.flatMap((event) =>
                  event === "pause"
                    ? Stream.drain(
                        Stream.fromEffect(
                          Deferred.succeed(paused, undefined).pipe(
                            Effect.zipRight(Effect.sleep(Duration.seconds(5))),
                          ),
                        ),
                      )
                    : Stream.make(event),
                ),
              ),
            ),
          ),
      };
      const id = `fake:${info.name}`;
      const layers = yield* startKeeper(id, scripted);
      const caller = yield* Effect.fork(
        execInSandbox(id, ["sh"]).pipe(Effect.provide(layers)),
      );
      yield* Deferred.await(paused);
      yield* TestClock.adjust(Duration.seconds(5));
      yield* Fiber.join(caller);
      return yield* (yield* FileSystem.FileSystem).readFileString(
        join(env.runtime, `fake-${info.name}.log`),
      );
    });

  const hi: ExecEvent = {
    _tag: "Stdout",
    bytes: new TextEncoder().encode("hi\n"),
  };
  const exit: ExecEvent = { _tag: "Exit", code: 0 };

  it.scoped("the Keeper logs when the first output byte came", () => {
    const env = makeEnv();
    return Effect.gen(function* () {
      // Given: a command that writes at once, then runs 5 s more
      const events = [hi, "pause", exit] as const;
      // When
      const log = yield* scriptedExecLog(env, events);
      // Then
      expect(log).toContain(
        " exec sh out=3 err=0 exit=0 first=0.0s took=5.0s done\n",
      );
    }).pipe(Effect.provide(NodeContext.layer), runtimeConfig(env));
  });

  it.scoped("an empty output chunk is not the first byte", () => {
    const env = makeEnv();
    return Effect.gen(function* () {
      // Given: an empty chunk at once, the first byte 5 s later
      const empty: ExecEvent = { _tag: "Stdout", bytes: new Uint8Array(0) };
      const events = [empty, "pause", hi, exit] as const;
      // When
      const log = yield* scriptedExecLog(env, events);
      // Then
      expect(log).toContain(
        " exec sh out=3 err=0 exit=0 first=5.0s took=5.0s done\n",
      );
    }).pipe(Effect.provide(NodeContext.layer), runtimeConfig(env));
  });

  it("the Keeper log never holds exec arguments", async () => {
    // Given
    const env = makeEnv();
    const id = await makeSandbox(env, "fake");
    const name = id.slice("fake:".length);
    // When
    await runCli(env, ["exec", id, "--", "echo", "tok-3141"]);
    // Then
    const log = readFileSync(join(env.runtime, `fake-${name}.log`), "utf8");
    expect(log.includes("tok-3141")).toBe(false);
  });

  it("the Keeper log stays after delete", async () => {
    // Given
    const env = makeEnv();
    const id = await makeSandbox(env, "fake");
    const name = id.slice("fake:".length);
    await runCli(env, ["exec", id, "--", "true"]);
    // When
    await runCli(env, ["delete", id]);
    // Then
    expect(existsSync(join(env.runtime, `fake-${name}.log`))).toBe(true);
  });

  it("exec still works when the Keeper log cannot be written", async () => {
    // Given: a folder where the log file goes
    const env = makeEnv();
    const id = await makeSandbox(env, "fake");
    const name = id.slice("fake:".length);
    mkdirSync(join(env.runtime, `fake-${name}.log`));
    // When
    const result = await runCli(env, ["exec", id, "--", "echo", "hi"]);
    // Then
    expect({ stdout: result.stdout, exitCode: result.exitCode }).toEqual({
      stdout: "hi\n",
      exitCode: 0,
    });
  });
});
