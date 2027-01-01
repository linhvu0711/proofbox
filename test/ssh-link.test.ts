import { join } from "node:path";
import { Command, CommandExecutor, FileSystem } from "@effect/platform";
import { it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Ref, Scope, Stream } from "effect";
import { describe, expect } from "vitest";
import { captureCommand, collectEvents } from "../src/command-events.ts";
import { hostFiles } from "../src/host-files.ts";
import { keeperPaths } from "../src/keeper/paths.ts";
import type { InstanceListed } from "../src/namespace/namespace-api.ts";
import { makeOpenLink, makeSshForward } from "../src/namespace/ssh-link.ts";
import { scopedTempDir } from "./support/cli.ts";
import {
  HOST_KEY,
  inRuntime,
  inSandbox,
  openKeeperLink,
  PEM,
  sandboxApi,
  tempSshMaster,
} from "./support/fake-ssh.ts";
import type { NamespaceCall } from "./support/namespace-api.ts";
import { nodeFs } from "./support/node-fs.ts";
import { untilFile } from "./support/wait.ts";

// The [region, instance] of each GetSSHConfig call the fake API got.
const askedSshConfig = Effect.fn("sshLink.askedSshConfig")(
  (calls: Ref.Ref<ReadonlyArray<NamespaceCall>>) =>
    Ref.get(calls).pipe(
      Effect.map((all) =>
        all.flatMap((call) => (call.method === "sshConfig" ? [call.args] : [])),
      ),
    ),
);

// An `ssh` that logs its argv and exits 0 on every call, so the link comes
// back without a real handshake.
const fakeSsh = Effect.fn("sshLink.fakeSsh")(function* (log: string) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* scopedTempDir("proofbox-ssh-");
  const binDir = join(dir, "bin");
  yield* fs.makeDirectory(binDir);
  const path = join(binDir, "ssh");
  yield* fs.writeFileString(
    path,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\nexit 0\n`,
  );
  yield* fs.chmod(path, 0o755);
  return { binDir, path };
});

// An `ssh` that logs its argv, reports a bound local port like a real
// `ssh -v -L` does on stderr, then stays up for the scope.
const fakeSshForward = Effect.fn("sshLink.fakeSshForward")(function* (
  log: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* scopedTempDir("proofbox-ssh-");
  const binDir = join(dir, "bin");
  yield* fs.makeDirectory(binDir);
  const path = join(binDir, "ssh");
  yield* fs.writeFileString(
    path,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\nprintf 'debug1: Local forwarding listening on 127.0.0.1 port 40022\\n' >&2\nsleep 60\n`,
  );
  yield* fs.chmod(path, 0o755);
  return { binDir, path };
});

// The ssh call in `log` that ran the command `true` on a session of its own.
// The call that opens the next waiting session can come after it.
const trueCall = Effect.fn("sshLink.trueCall")(function* (log: string) {
  const fs = yield* FileSystem.FileSystem;
  return (yield* fs.readFileString(log))
    .split("\n")
    .filter((line) => line.endsWith(" true"))
    .at(-1);
});

// An `ssh` that answers every ctl probe (`-O`) with exit 0 and runs any
// other call's remote line with sh on this machine. `own` counts the
// commands that ran on a session of their own, not on the waiting one.
const fakeSshRunning = Effect.fn("sshLink.fakeSshRunning")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* scopedTempDir("proofbox-ssh-");
  const path = join(dir, "ssh");
  const log = join(dir, "own.log");
  yield* fs.writeFileString(log, "");
  yield* fs.writeFileString(
    path,
    `#!/bin/sh\ncase " $* " in *" -O "*) exit 0 ;; *" ProxyCommand=false "*) ;; *) echo own >> "${log}" ;; esac\nfor line; do :; done\nSHELL=/bin/sh exec sh -c "$line"\n`,
    { mode: 0o755 },
  );
  return {
    path,
    own: Effect.map(
      fs.readFileString(log),
      (text) => text.split("\n").length - 1,
    ),
  };
});

// The real executor, but the start of every waiting session after the first
// is held, its process running, until `release`. `held` ends at that start.
const holdNextSession = Effect.fn("sshLink.holdNextSession")(function* () {
  const real = yield* CommandExecutor.CommandExecutor;
  const held = yield* Deferred.make<void>();
  const gate = yield* Deferred.make<void>();
  const starts = yield* Ref.make(0);
  const executor = CommandExecutor.makeExecutor((command) =>
    Effect.tap(real.start(command), () =>
      command._tag === "StandardCommand" &&
      command.args.includes("ProxyCommand=false")
        ? Effect.flatMap(
            Ref.getAndUpdate(starts, (n) => n + 1),
            (before) =>
              before === 0
                ? Effect.void
                : Effect.zipRight(
                    Deferred.succeed(held, undefined),
                    Deferred.await(gate),
                  ),
          )
        : Effect.void,
    ),
  );
  return {
    executor,
    held: Deferred.await(held),
    release: Deferred.succeed(gate, undefined),
  };
});

// The Keeper as a link's owner, with the log of Sandbox abc123def4567's
// Keeper.
const keeperOwner = Effect.map(
  keeperPaths({ provider: "ns", name: "abc123def4567" }),
  (paths) => ({ by: "keeper" as const, log: paths.log }),
);

describe("ssh link", () => {
  it.effect(
    "the link dials the GetSSHConfig endpoint with its key and pinned host keys",
    () => {
      return inRuntime((runtime) =>
        Effect.gen(function* () {
          const log = join(runtime, "ssh.log");
          const fake = yield* fakeSsh(log);
          const { api, calls } = yield* sandboxApi();
          const executor = yield* CommandExecutor.CommandExecutor;
          const files = yield* hostFiles({
            prefix: "ns",
            region: undefined,
            name: "abc123def4567",
          });
          // The gateway key lives next to the control socket under a name
          // with no .pub sibling — ssh would compare the ephemeral key to
          // the create-time local public key otherwise.
          const sshKey = `${files.control.replace(/\.ctl$/, "")}.sshkey`;
          // When
          const link = yield* makeOpenLink(api, executor, nodeFs, fake.path)(
            { name: "abc123def4567", region: "us" },
            files,
            yield* keeperOwner,
            { to: "gateway" },
          );
          yield* link.run("true");
          // Then: GetSSHConfig was asked in the id's region for its instance
          expect(yield* askedSshConfig(calls)).toEqual([
            ["us", "abc123def4567"],
          ]);
          // ... and the ssh argv holds the key, the pinned host keys, and the
          // endpoint target
          const fs = yield* FileSystem.FileSystem;
          const argv = yield* trueCall(log);
          expect(argv).toContain(` -i ${sshKey} `);
          expect(argv).toContain("abc123def4567@ssh.iad4.namespace.so");
          expect(argv).toContain("StrictHostKeyChecking=yes");
          expect(argv).toContain(`UserKnownHostsFile=${files.knownHosts}`);
          expect(argv).not.toContain("StrictHostKeyChecking=no");
          // The key file holds the returned key, owner-only
          expect(yield* fs.readFileString(sshKey)).toBe(
            new TextDecoder().decode(PEM),
          );
          expect((yield* fs.stat(sshKey)).mode & 0o777).toBe(0o600);
          // ... and the known_hosts file pins the returned host keys, owner-only
          expect(yield* fs.readFileString(files.knownHosts)).toBe(
            `ssh.iad4.namespace.so ${HOST_KEY}\n`,
          );
          expect((yield* fs.stat(files.knownHosts)).mode & 0o777).toBe(0o600);
        }),
      );
    },
  );

  it.effect(
    "the forward dials the GetSSHConfig endpoint with ssh -L, its key, and the keep-alive",
    () => {
      return inRuntime((runtime) =>
        Effect.gen(function* () {
          const log = join(runtime, "ssh.log");
          const fake = yield* fakeSshForward(log);
          const { api, calls } = yield* sandboxApi();
          const executor = yield* CommandExecutor.CommandExecutor;
          // When
          const forward = yield* makeSshForward(
            api,
            executor,
            nodeFs,
            fake.path,
          )({ name: "abc123def4567", region: "us" }, 5900);
          // Then: GetSSHConfig was asked in the id's region for its instance
          expect(yield* askedSshConfig(calls)).toEqual([
            ["us", "abc123def4567"],
          ]);
          // ... and the reported port is the one ssh bound
          expect(forward.port).toBe(40022);
          // ... and ssh ran -N -L to the gateway with the key and pinned hosts
          const fs = yield* FileSystem.FileSystem;
          const argv = yield* fs.readFileString(log);
          expect(argv).toContain("-N");
          expect(argv).toContain("-L");
          expect(argv).toContain(":5900");
          expect(argv).toContain("abc123def4567@ssh.iad4.namespace.so");
          expect(argv).toContain("StrictHostKeyChecking=yes");
          expect(argv).not.toContain("StrictHostKeyChecking=no");
          expect(argv).toContain(
            "-o ServerAliveInterval=10 -o ServerAliveCountMax=3",
          );
          // ... and its key and known_hosts files are owner-only
          const paths = yield* keeperPaths({
            provider: "ns",
            name: "abc123def4567",
          });
          const key = join(paths.dir, `ns-f${process.pid}-0.sshkey`);
          expect([
            (yield* fs.stat(key)).mode & 0o777,
            (yield* fs.stat(`${key}.known-hosts`)).mode & 0o777,
          ]).toEqual([0o600, 0o600]);
        }),
      );
    },
  );

  it.live("a Live view forward to a deleted Sandbox fails gone", () => {
    return inRuntime(() =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { dir, fake } = yield* tempSshMaster();
        // Given: the forward's ssh exits 255 at once, and the Namespace list
        // no longer holds the Sandbox
        yield* fs.writeFileString(join(dir, "cut"), "");
        const { api } = yield* sandboxApi();
        const executor = yield* CommandExecutor.CommandExecutor;
        // When
        const error = yield* Effect.flip(
          makeSshForward(
            api,
            executor,
            nodeFs,
            fake.path,
          )({ name: "abc123def4567", region: "us" }, 5900),
        );
        // Then
        expect({ _tag: error._tag, message: error.message }).toEqual({
          _tag: "SandboxGoneError",
          message:
            "Sandbox ns:us:abc123def4567 is gone. Make a new one: proofbox create",
        });
      }),
    );
  });

  it.live("run gives the remote command an empty stdin", () => {
    return inRuntime(() =>
      Effect.gen(function* () {
        // Given
        const fake = yield* fakeSshRunning();
        const { link } = yield* openKeeperLink(fake, []);
        // When
        const result = yield* link.run('read x; echo "rc:$?"');
        // Then
        expect({ result, own: yield* fake.own }).toEqual({
          result: { exitCode: 0, stdout: "rc:1\n", stderr: "" },
          own: 0,
        });
      }),
    );
  });

  it.live("a Keeper link command runs unchanged on the waiting session", () => {
    return inRuntime(() =>
      Effect.gen(function* () {
        // Given: input of every byte
        const fake = yield* fakeSshRunning();
        const { link } = yield* openKeeperLink(fake, []);
        const input = Uint8Array.from({ length: 256 }, (_, byte) => byte);
        // When
        const result = yield* collectEvents(
          link.stream(
            `printf '%s' 'it'\\''s "ぁé" \\n %d
end'; cat; echo warn >&2; exit 7`,
            { stdin: Stream.make(input) },
          ),
        );
        // Then
        const text = new TextEncoder().encode('it\'s "ぁé" \\n %d\nend');
        expect({
          exitCode: result.exitCode,
          stdout: Array.from(result.stdoutBytes),
          stderr: result.stderr,
          own: yield* fake.own,
        }).toEqual({
          exitCode: 7,
          stdout: [...text, ...input],
          stderr: "warn\n",
          own: 0,
        });
      }),
    );
  });

  for (const order of [
    ["one", "two"],
    ["two", "one"],
  ]) {
    it.live(
      `two commands at once each get their own input and output, ${order[0]} first`,
      () => {
        return inRuntime(() =>
          Effect.gen(function* () {
            // Given: one waiting session, and no next one until both ran
            const fake = yield* fakeSshRunning();
            const next = yield* holdNextSession();
            const { link } = yield* openKeeperLink(fake, [], next.executor);
            // When
            const results = yield* Effect.forEach(
              order,
              (word) =>
                collectEvents(
                  link.stream(`echo ${word}; cat`, {
                    stdin: Stream.make(new TextEncoder().encode(`in ${word}`)),
                  }),
                ),
              { concurrency: "unbounded" },
            ).pipe(Effect.ensuring(next.release));
            // Then
            expect({
              stdout: results.map((result) => result.stdout),
              own: yield* fake.own,
            }).toEqual({
              stdout: order.map((word) => `${word}\nin ${word}`),
              own: 1,
            });
          }),
        );
      },
    );
  }

  for (const [name, ride, user] of [
    [
      "a Mac link reaches runner@127.0.0.1 through the gateway with the Sandbox key and the pinned sshd host key",
      false,
      "runner",
    ],
    ["a CLI Mac link rides the Keeper's master over sshd", true, "runner"],
    [
      "a Linux link reaches root@127.0.0.1 through the gateway with the Sandbox key and the pinned sshd host key",
      false,
      "root",
    ],
  ] as const) {
    it.effect(name, () => {
      return inRuntime((runtime) =>
        Effect.gen(function* () {
          // Given
          const log = join(runtime, "ssh.log");
          const fake = yield* fakeSsh(log);
          const { api, calls } = yield* sandboxApi();
          const executor = yield* CommandExecutor.CommandExecutor;
          const files = yield* hostFiles({
            prefix: "ns",
            region: undefined,
            name: "abc123def4567",
          });
          const sshKey = `${files.control.replace(/\.ctl$/, "")}.sshkey`;
          if (ride) {
            yield* (yield* FileSystem.FileSystem).writeFileString(
              `${files.control.replace(/\.ctl$/, "")}.sshtarget`,
              "abc123def4567@ssh.iad4.namespace.so\n",
            );
          }
          // When
          const link = yield* makeOpenLink(api, executor, nodeFs, fake.path)(
            { name: "abc123def4567", region: "us" },
            files,
            ride ? { by: "cli" } : yield* keeperOwner,
            { to: "sshd", user },
          );
          yield* link.run("true");
          // Then
          expect(yield* askedSshConfig(calls)).toEqual(
            ride ? [] : [["us", "abc123def4567"]],
          );
          const argv = (yield* trueCall(log)) ?? "";
          const start = `-S ${files.control} -i ${files.key} `;
          expect(argv.slice(0, start.length)).toBe(start);
          expect(argv).toContain(`UserKnownHostsFile=${files.sshdKnownHosts}`);
          expect(argv).toContain("StrictHostKeyChecking=yes");
          const end = ` ${user}@127.0.0.1 true`;
          expect(argv.slice(-end.length)).toBe(end);
          expect(argv).toContain(
            `ProxyCommand='${fake.path}' '-i' '${sshKey}' '-o' 'BatchMode=yes' '-o' 'StrictHostKeyChecking=yes' '-o' 'UserKnownHostsFile=${files.knownHosts}' '-o' 'LogLevel=ERROR' '-o' 'ServerAliveInterval=10' '-o' 'ServerAliveCountMax=3' '-W' '127.0.0.1:22' 'abc123def4567@ssh.iad4.namespace.so'`,
          );
          // ... and the master carries keep-alive, so a stalled link ends in
          // 30 to 40 s, not at the 120 s helper limit
          expect(argv).toContain("ServerAliveInterval=10");
          expect(argv).toContain("ServerAliveCountMax=3");
          expect(argv).not.toContain(" abc123def4567@ssh.iad4.namespace.so");
        }),
      );
    });
  }
});

describe("Keeper link reopen", () => {
  const here: ReadonlyArray<InstanceListed> = [
    { id: "abc123def4567", labels: {} },
  ];

  it.live(
    "a gateway link shares its SSH answer with an sshd open while it is open",
    () => {
      return inSandbox(() =>
        Effect.gen(function* () {
          const { fake } = yield* tempSshMaster();
          // Given: an API that notes each SSH access it gives
          const { api, calls } = yield* sandboxApi(here);
          const executor = yield* CommandExecutor.CommandExecutor;
          const files = yield* hostFiles({
            prefix: "ns",
            region: undefined,
            name: "abc123def4567",
          });
          const openLink = makeOpenLink(api, executor, nodeFs, fake.path);
          const ref = { name: "abc123def4567", region: "us" };
          // When: a gateway and an sshd link in one scope, then an sshd
          // link once that scope has closed
          yield* Effect.scoped(
            Effect.zipRight(
              openLink(ref, files, { by: "cli" }, { to: "gateway" }),
              openLink(ref, files, { by: "cli" }, { to: "sshd", user: "root" }),
            ),
          );
          yield* Effect.scoped(
            openLink(ref, files, { by: "cli" }, { to: "sshd", user: "root" }),
          );
          // Then
          expect({
            asked: yield* askedSshConfig(calls),
            masterStarts: yield* fake.masterStarts,
          }).toEqual({
            asked: [
              ["us", "abc123def4567"],
              ["us", "abc123def4567"],
            ],
            masterStarts: 3,
          });
        }),
      );
    },
  );

  it.live(
    "a Keeper link whose master died opens a new master on the next run",
    () => {
      return inSandbox(() =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { dir, fake } = yield* tempSshMaster();
          // Given: a Keeper link whose first run went over its master
          const { link } = yield* openKeeperLink(fake, here);
          yield* link.run("true");
          // When: the master drops
          yield* fs.remove(join(dir, "alive"));
          const result = yield* link.run("true");
          // Then
          expect({ masterStarts: yield* fake.masterStarts, result }).toEqual({
            masterStarts: 2,
            result: { exitCode: 0, stdout: "ok\n", stderr: "" },
          });
        }),
      );
    },
  );

  it.live(
    "a Keeper link that cannot open again fails link-lost, and the next run tries again",
    () => {
      return inSandbox(() =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { dir, fake } = yield* tempSshMaster();
          // Given
          const { link } = yield* openKeeperLink(fake, here);
          yield* link.run("true");
          // When: the master drops and the gateway does not answer
          yield* fs.remove(join(dir, "alive"));
          yield* fs.writeFileString(join(dir, "refuse"), "");
          const first = yield* Effect.flip(link.run("true"));
          yield* Effect.flip(link.run("true"));
          // Then
          expect({
            first: first.message,
            masterStarts: yield* fake.masterStarts,
          }).toEqual({
            first:
              "Could not connect to Sandbox ns:us:abc123def4567 over SSH (ssh: connect to host ssh.iad4.namespace.so port 22: Operation timed out). Try again in a minute.",
            masterStarts: 3,
          });
        }),
      );
    },
  );

  it.live(
    "a Keeper link whose Sandbox was deleted while it was down fails gone",
    () => {
      return inSandbox(() =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { dir, fake } = yield* tempSshMaster();
          // Given: the Namespace list no longer holds the Sandbox
          const { link } = yield* openKeeperLink(fake, []);
          yield* link.run("true");
          // When
          yield* fs.remove(join(dir, "alive"));
          yield* fs.writeFileString(join(dir, "refuse"), "");
          const error = yield* Effect.flip(link.run("true"));
          // Then
          expect({ _tag: error._tag, message: error.message }).toEqual({
            _tag: "SandboxGoneError",
            message:
              "Sandbox ns:us:abc123def4567 is gone. Make a new one: proofbox create",
          });
        }),
      );
    },
  );

  it.live("a Keeper link logs one line each time it opens again", () => {
    return inSandbox(() =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { dir, fake } = yield* tempSshMaster();
        // Given
        const { link, paths } = yield* openKeeperLink(fake, here);
        // When: the master drops twice
        yield* link.run("true");
        yield* fs.remove(join(dir, "alive"));
        yield* link.run("true");
        yield* fs.remove(join(dir, "alive"));
        yield* link.run("true");
        // Then
        const lines = (yield* fs.readFileString(paths.log))
          .trimEnd()
          .split("\n")
          .map((line) => {
            const fields = line.split(" ");
            return [...fields.slice(1, 7), fields.at(-1)];
          });
        expect(lines).toEqual([
          ["link", "reopen", "out=0", "err=0", "exit=-", "first=-", "done"],
          ["link", "reopen", "out=0", "err=0", "exit=-", "first=-", "done"],
        ]);
      }),
    );
  });

  // `cut`: the command's own ssh exits 255 while the master answers, as a
  // mux client does when its master dies. `drop`: the master dies once the
  // waiting session has the command, and no start mark comes back.
  for (const [when, steer, plainCalls] of [
    ["after it started", "cut", 1],
    ["before its start was seen", "drop", 0],
  ] as const) {
    it.live(
      `a Keeper link command cut off mid-way fails as a dropped link, ${when}`,
      () => {
        return inSandbox(() =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const { dir, fake } = yield* tempSshMaster();
            // Given
            yield* fs.writeFileString(join(dir, steer), "");
            const { link } = yield* openKeeperLink(fake, here);
            // When
            const error = yield* Effect.flip(
              Stream.runDrain(link.stream("true")),
            );
            // Then
            expect({
              tag: error._tag,
              message: error.message,
              plainCalls: yield* fake.plainCalls,
            }).toEqual({
              tag: "LinkDroppedError",
              message:
                "Could not connect to Sandbox ns:us:abc123def4567 over SSH (the ssh link dropped mid-command). Try again in a minute.",
              plainCalls,
            });
          }),
        );
      },
    );
  }

  // `lost`: the waiting session ends once it has read the command. `deaf`:
  // it takes no input any more, and ends after the command was sent.
  for (const steer of ["lost", "deaf"] as const) {
    it.live(
      `a command its waiting session never started runs once, with its input, ${steer}`,
      () => {
        return inSandbox(() =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const { dir, fake } = yield* tempSshMaster();
            // Given
            const go = join(dir, "go");
            yield* Command.exitCode(Command.make("mkfifo", go));
            yield* fs.writeFileString(join(dir, steer), "");
            const { link } = yield* openKeeperLink(fake, here);
            if (steer === "deaf") {
              yield* untilFile(
                join(dir, "deaf.log"),
                (text) => text !== undefined,
              );
            }
            // When
            const command = yield* Effect.fork(
              collectEvents(
                link.stream("true", {
                  stdin: Stream.make(new TextEncoder().encode("in")),
                }),
              ),
            );
            if (steer === "deaf") {
              yield* fs.writeFileString(go, "go\n");
            }
            const { stdout } = yield* Fiber.join(command);
            // Then
            expect({
              stdout,
              plainCalls: yield* fake.plainCalls,
              input: yield* fs.readFileString(join(dir, "stdin")),
            }).toEqual({ stdout: "ok\n", plainCalls: 1, input: "in" });
          }),
        );
      },
    );
  }

  // Each row gives the ssh processes of sessions its step should have
  // ended that still run.
  const sessions = Effect.fn("sshLink.sessions")(function* (dir: string) {
    const { stdout } = yield* captureCommand(
      Command.make("pgrep", "-f", `${join(dir, "bin", "ssh")} -T`),
    );
    return stdout.split("\n").filter((pid) => pid !== "");
  });
  const openScoped = Effect.fn("sshLink.openScoped")(function* (
    executor?: CommandExecutor.CommandExecutor,
  ) {
    const { dir, fake } = yield* tempSshMaster();
    const scope = yield* Scope.make();
    const { link } = yield* openKeeperLink(fake, here, executor).pipe(
      Scope.extend(scope),
    );
    return { dir, link, close: Scope.close(scope, Exit.void) };
  });
  const leftBy = {
    "a reopened link": Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dir, link, close } = yield* openScoped();
      const before = yield* sessions(dir);
      yield* fs.remove(join(dir, "alive"));
      yield* link.run("true");
      const after = yield* sessions(dir);
      yield* close;
      return { before, left: before.filter((pid) => after.includes(pid)) };
    }),
    "a closed link": Effect.gen(function* () {
      const { dir, close } = yield* openScoped();
      const before = yield* sessions(dir);
      yield* close;
      return { before, left: yield* sessions(dir) };
    }),
    "a link closed while its next session opens": Effect.gen(function* () {
      const next = yield* holdNextSession();
      const { dir, link, close } = yield* openScoped(next.executor);
      yield* link.run("true");
      yield* next.held;
      const before = yield* sessions(dir);
      const closing = yield* Effect.fork(close);
      yield* Effect.yieldNow();
      yield* next.release;
      yield* Fiber.join(closing);
      return { before, left: yield* sessions(dir) };
    }),
    "a command its Caller left": Effect.gen(function* () {
      const { dir, link, close } = yield* openScoped();
      const before = yield* sessions(dir);
      const command = yield* Effect.fork(
        Stream.runDrain(link.stream("true", { stdin: Stream.never })),
      );
      yield* untilFile(join(dir, "ran.log"), (text) => text !== undefined);
      yield* Fiber.interrupt(command);
      const after = yield* sessions(dir);
      yield* close;
      return { before, left: before.filter((pid) => after.includes(pid)) };
    }),
  };
  for (const [name, left] of Object.entries(leftBy)) {
    it.live(`${name} leaves no ssh process`, () => {
      return inSandbox(() =>
        Effect.gen(function* () {
          // Given, When
          const pids = yield* left;
          // Then
          expect({ before: pids.before.length, left: pids.left }).toEqual({
            before: 1,
            left: [],
          });
        }),
      );
    });
  }

  it.live("two runs on a dropped Keeper link open it once", () => {
    return inSandbox(() =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { dir, fake } = yield* tempSshMaster();
        // Given: a new master waits for a line on the fifo `go` between its
        // start and its socket
        const { link } = yield* openKeeperLink(fake, here);
        yield* link.run("true");
        const go = join(dir, "go");
        yield* Command.exitCode(Command.make("mkfifo", go));
        yield* fs.writeFileString(join(dir, "hold"), "");
        // When: two runs find the master dropped at once, and the new
        // master goes on once its start is in the log. The run that waits
        // blocks on the open permit before it runs a check, so it logs
        // nothing to wait on.
        yield* fs.remove(join(dir, "alive"));
        const runs = yield* Effect.fork(
          Effect.all([link.run("true"), link.run("true")], {
            concurrency: "unbounded",
          }),
        );
        yield* untilFile(
          fake.log,
          (text) =>
            (text ?? "").split("\n").filter((line) => line.startsWith("-M "))
              .length >= 2,
        );
        yield* fs.writeFileString(go, "go\n");
        const results = yield* Fiber.join(runs);
        // Then
        expect({
          masterStarts: yield* fake.masterStarts,
          results: results.map((result) => result.stdout),
        }).toEqual({ masterStarts: 2, results: ["ok\n", "ok\n"] });
      }),
    );
  });
});
