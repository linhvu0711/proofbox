import { join } from "node:path";
import { CommandExecutor, FileSystem } from "@effect/platform";
import type { PlatformError } from "@effect/platform/Error";
import { NodeContext } from "@effect/platform-node";
import { ConfigProvider, Effect, type Scope } from "effect";
import { isSystemError } from "../../src/errors.ts";
import { hostFiles } from "../../src/host-files.ts";
import { keeperPaths } from "../../src/keeper/paths.ts";
import type {
  InstanceListed,
  SshConfig,
} from "../../src/namespace/namespace-api.ts";
import { makeOpenLink } from "../../src/namespace/ssh-link.ts";
import { scopedTempDir } from "./cli.ts";
import { fakeNamespaceApi } from "./namespace-api.ts";
import { nodeFs } from "./node-fs.ts";
import { untilFile } from "./wait.ts";

// An `ssh` whose ControlMaster the test can drop. Files in `dir` steer it:
// `alive` stands for every master's link, so `-O check` answers 0 only
// while it and the `-S` socket that master made exist; `refuse` makes a
// new master fail as an unreachable gateway does;
// `hold` makes a new master wait for a line on the fifo `go`, which the
// test makes, before it comes up; `cut` makes every command exit 255, as
// a mux client does when its master dies. A waiting session, told by its
// ProxyCommand=false, runs its line with `loginShell` as its $SHELL. `slow`
// keeps it from ever getting ready; `lost` makes it exit 255 once it has read a command, as ssh does on a signal; `deaf`
// makes it take no input, and exit 1, its shell's own code, once a line
// comes on the fifo `go`.
const sshScript = (dir: string) => `#!/bin/sh
set -eu
d='${dir}'
printf '%s\\n' "$*" >> "$d/ssh.log"
ctl=''
prev=''
for arg in "$@"; do
  if [ "$prev" = "-S" ]; then ctl="$arg"; fi
  prev="$arg"
done
case " $* " in
  *" -O check "*) test -e "$d/alive" && test -e "$ctl"; exit $? ;;
  *" -O exit "*) rm -f "$ctl"; exit 0 ;;
  *" -M "*)
    if [ -e "$d/refuse" ]; then
      echo 'ssh: connect to host ssh.iad4.namespace.so port 22: Operation timed out' >&2
      exit 255
    fi
    if [ -e "$d/hold" ]; then
      read _ < "$d/go"
    fi
    touch "$d/alive" "$ctl"
    exec sleep 600 ;;
esac
case " $* " in
  *" -o ProxyCommand=false "*)
    ready() { printf '\\037proofbox-ready\\n'; }
    if [ -e "$d/slow" ]; then while read _; do :; done; exit 255; fi
    if [ -e "$d/lost" ]; then ready; read _; exit 255; fi
    if [ -e "$d/deaf" ]; then exec 0<&-; ready; read _ < "$d/go"; exit 1; fi
    SHELL="$d/bin/login-shell" sh -c "$prev"
    exit $? ;;
esac
exec "$d/bin/login-shell" -c "$prev"
`;

// What every command runs as: it notes the run, and answers `ok`.
const loginShell = (dir: string) => `#!/bin/sh
set -eu
echo ran >> '${dir}/ran.log'
if [ -e '${dir}/cut' ]; then exit 255; fi
cat > '${dir}/stdin'
echo ok
`;

export interface FakeSsh {
  readonly binDir: string;
  readonly path: string;
  readonly log: string;
  // The masters started and the commands run, read from the logs.
  readonly masterStarts: Effect.Effect<number, PlatformError>;
  readonly plainCalls: Effect.Effect<number, PlatformError>;
  // Ends once the link has opened `count` waiting sessions.
  readonly untilSessions: (count: number) => Effect.Effect<void>;
}

export const fakeSshMaster = Effect.fn("fakeSsh.fakeSshMaster")(function* (
  dir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const binDir = join(dir, "bin");
  yield* fs.makeDirectory(binDir, { recursive: true });
  const path = join(binDir, "ssh");
  const log = join(dir, "ssh.log");
  yield* fs.writeFileString(path, sshScript(dir), { mode: 0o755 });
  yield* fs.writeFileString(join(binDir, "login-shell"), loginShell(dir), {
    mode: 0o755,
  });
  // Nothing has run yet when a log is not made.
  const linesOf = (file: string) =>
    fs.readFileString(file).pipe(
      Effect.map((text) => text.split("\n")),
      Effect.catchIf(
        (error) => isSystemError(error, "NotFound"),
        () => Effect.succeed([]),
      ),
    );
  const fake: FakeSsh = {
    binDir,
    path,
    log,
    masterStarts: Effect.map(
      linesOf(log),
      (all) => all.filter((line) => line.startsWith("-M ")).length,
    ),
    plainCalls: Effect.map(
      linesOf(join(dir, "ran.log")),
      (all) => all.filter((line) => line !== "").length,
    ),
    untilSessions: (count) =>
      untilFile(
        log,
        (text) => (text ?? "").split("ProxyCommand=false").length > count,
      ),
  };
  return fake;
});

export const PEM = new TextEncoder().encode(
  "-----BEGIN OPENSSH PRIVATE KEY-----\nZm9v\n-----END OPENSSH PRIVATE KEY-----\n",
);
export const HOST_KEY = "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTY=";

// What GetSSHConfig answers for Sandbox ns:us:abc123def4567: its gateway
// login, the PEM key, and the pinned host key.
export const SANDBOX_SSH: SshConfig = {
  username: "abc123def4567",
  endpoint: "ssh.iad4.namespace.so",
  privateKey: new Uint8Array(PEM),
  hostKeys: [HOST_KEY],
};

// A Namespace API that answers GetSSHConfig with SANDBOX_SSH and lists
// `instances`; every call goes in `calls`.
export const sandboxApi = Effect.fn("fakeSsh.sandboxApi")(
  (instances: ReadonlyArray<InstanceListed> = []) =>
    fakeNamespaceApi({
      instances,
      answers: { sshConfig: () => Effect.succeed(SANDBOX_SSH) },
    }),
);

// Runs `body` as proofbox runs a command: scoped, on Node, with a fresh
// runtime folder the scope removes, and `config` on top.
export const inRuntime = Effect.fn("fakeSsh.inRuntime")(
  <A, E>(
    body: (
      runtime: string,
    ) => Effect.Effect<A, E, Scope.Scope | NodeContext.NodeContext>,
    config: Readonly<Record<string, string>> = {},
  ) =>
    Effect.gen(function* () {
      const runtime = yield* scopedTempDir("proofbox-runtime-");
      return yield* body(runtime).pipe(
        Effect.withConfigProvider(
          ConfigProvider.fromMap(
            new Map([
              ["PROOFBOX_RUNTIME_DIR", runtime],
              ...Object.entries(config),
            ]),
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeContext.layer)),
);

// As inRuntime, with a link wait of 0 s, so the first failed link open is
// final.
export const inSandbox = Effect.fn("fakeSsh.inSandbox")(
  <A, E>(
    body: (
      runtime: string,
    ) => Effect.Effect<A, E, Scope.Scope | NodeContext.NodeContext>,
  ) => inRuntime(body, { PROOFBOX_NS_LINK_WAIT: "0s" }),
);

// A fakeSshMaster in a folder the caller's scope removes.
export const tempSshMaster = Effect.fn("fakeSsh.tempSshMaster")(function* () {
  const dir = yield* scopedTempDir("proofbox-ssh-");
  return { dir, fake: yield* fakeSshMaster(dir) };
});

// A Keeper link on `fake`, over sshd as root, to Sandbox
// ns:us:abc123def4567, with the Namespace list answering `listed`.
export const openKeeperLink = Effect.fn("fakeSsh.openKeeperLink")(function* (
  fake: Pick<FakeSsh, "path">,
  listed: ReadonlyArray<InstanceListed>,
) {
  const { api } = yield* sandboxApi(listed);
  const executor = yield* CommandExecutor.CommandExecutor;
  const paths = yield* keeperPaths({
    provider: "ns",
    name: "abc123def4567",
  });
  const link = yield* makeOpenLink(api, executor, nodeFs, fake.path)(
    { name: "abc123def4567", region: "us" },
    yield* hostFiles({
      prefix: "ns",
      region: undefined,
      name: "abc123def4567",
    }),
    { by: "keeper", log: paths.log },
    { to: "sshd", user: "root" },
  );
  return { link, paths };
});
