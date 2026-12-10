import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CommandExecutor, FileSystem } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { ConfigProvider, Effect, type Scope } from "effect";
import { keeperPaths } from "../../src/keeper/paths.ts";
import type {
  InstanceListed,
  SshConfig,
} from "../../src/namespace/namespace-api.ts";
import { makeOpenLink } from "../../src/namespace/ssh-link.ts";
import { fakeNamespaceApi } from "./namespace-api.ts";
import { nodeFs } from "./node-fs.ts";

// An `ssh` whose ControlMaster the test can drop. Files in `dir` steer it:
// `alive` stands for every master's link, so `-O check` answers 0 only
// while it and the `-S` socket that master made exist; `refuse` makes a
// new master fail as an unreachable gateway does;
// `hold` makes a new master wait for `go` before it comes up; `cut` makes
// every command exit 255, as a mux client does when its master dies.
export const fakeSshMaster = (dir: string) => {
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const path = join(binDir, "ssh");
  const log = join(dir, "ssh.log");
  writeFileSync(
    path,
    `#!/bin/sh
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
      while [ ! -e "$d/go" ]; do sleep 0.05; done
    fi
    touch "$d/alive" "$ctl"
    exec sleep 600 ;;
esac
if [ -e "$d/cut" ]; then exit 255; fi
cat > "$d/stdin"
echo ok
`,
    { mode: 0o755 },
  );
  const lines = () => {
    try {
      return readFileSync(log, "utf8").split("\n");
    } catch (error) {
      // No ssh call has run yet, so the log is not made.
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        return [];
      }
      throw error;
    }
  };
  return {
    binDir,
    path,
    log,
    masterStarts: () => lines().filter((line) => line.startsWith("-M ")).length,
    plainCalls: () =>
      lines().filter(
        (line) =>
          line !== "" && !line.startsWith("-M ") && !line.includes(" -O "),
      ).length,
  };
};

export const PEM = Buffer.from(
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
      const fs = yield* FileSystem.FileSystem;
      const runtime = yield* fs.makeTempDirectoryScoped({
        prefix: "proofbox-runtime-",
      });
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
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "proofbox-ssh-" });
  return { dir, fake: fakeSshMaster(dir) };
});

// A Keeper link on `fake`, over sshd as root, to Sandbox
// ns:us:abc123def4567, with the Namespace list answering `listed`.
export const openKeeperLink = (
  fake: ReturnType<typeof fakeSshMaster>,
  listed: ReadonlyArray<InstanceListed>,
) =>
  Effect.gen(function* () {
    const { api } = yield* sandboxApi(listed);
    const executor = yield* CommandExecutor.CommandExecutor;
    const paths = yield* keeperPaths({
      provider: "ns",
      name: "abc123def4567",
    });
    const link = yield* makeOpenLink(api, executor, nodeFs, fake.path)(
      { name: "abc123def4567", region: "us" },
      paths,
      "keeper",
      { to: "sshd", user: "root" },
    );
    return { link, paths };
  });
