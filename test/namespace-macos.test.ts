import { join } from "node:path";
import { Command, FileSystem } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { it } from "@effect/vitest";
import {
  Chunk,
  ConfigProvider,
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Queue,
  Redacted,
  Ref,
  Stream,
  TestClock,
} from "effect";
import { afterEach, describe, expect } from "vitest";
import {
  CHECKS_START,
  checksTrailer,
  runCommand,
} from "../src/command-checks.ts";
import { ProviderUnavailableError } from "../src/errors.ts";
import { hostFiles } from "../src/host-files.ts";
import { macKillCount, makeMacHost } from "../src/namespace/mac-host.ts";
import type { InstanceListed } from "../src/namespace/namespace-api.ts";
import { makeNamespaceProvider } from "../src/namespace/namespace-provider.ts";
import type {
  HostResult,
  Link,
  LinkRoute,
  OpenLink,
  SshForward,
} from "../src/namespace/ssh-link.ts";
import { Progress } from "../src/progress.ts";
import type { ExecEvent } from "../src/provider.ts";
import { shellJoin } from "../src/shell.ts";
import type { Size } from "../src/size.ts";
import { TOOL_BUNDLE } from "../src/tool-bundle.ts";
import { cleanupEnvs, scopedTempDir } from "./support/cli.ts";
import { nodeExecutor } from "./support/executor.ts";
import {
  listsOneMac,
  runOnFakeNamespace,
} from "./support/fake-namespace-api.ts";
import { noProgress } from "./support/layers.ts";
import {
  callLines,
  fakeNamespaceApi,
  hostAnswers,
  type NamespaceCall,
} from "./support/namespace-api.ts";
import { unusedHost } from "./support/namespace-hosts.ts";
import { nodeFs } from "./support/node-fs.ts";
import { CapturedOutput, testOutput } from "./support/output.ts";

interface Answer {
  readonly exitCode?: number;
  readonly stdout?: string | Uint8Array;
  readonly stderr?: string;
  // What a `stream` call sends, in place of its stdout and exit code.
  readonly events?: ReadonlyArray<ExecEvent>;
}

interface MacOptions {
  readonly answer?: (line: string) => Answer | undefined;
  // Runs as the Link runs a line, e.g. to let a step take time.
  readonly during?: (line: string) => Effect.Effect<void>;
  // The ssh forward a Mac Live view asks for; `forwards` notes it.
  readonly portForward?: SshForward;
  readonly sshdDown?: true;
  // The hosts the Compute API lists, each under its labels and region.
  readonly instances?: ReadonlyArray<
    InstanceListed & { readonly region?: string }
  >;
}

// A Namespace Mac behind fakes: the Compute API records its calls, the
// Link records each command line it runs and answers it from `answer`
// (exit 0 by default).
const makeMac = Effect.fn("namespaceMacosTest.makeMac")(function* (
  options: MacOptions = {},
) {
  const answer = options.answer ?? (() => undefined);
  const during = options.during ?? (() => Effect.void);
  const portForward: SshForward =
    options.portForward ?? (() => Effect.die("unused"));
  const sshdDown = options.sshdDown;
  const instances = options.instances ?? [];
  const { api, calls } = yield* fakeNamespaceApi({
    instances,
    answers: hostAnswers,
  });
  const commands = yield* Ref.make<ReadonlyArray<string>>([]);
  const links = yield* Ref.make<ReadonlyArray<string>>([]);
  const forwards = yield* Ref.make<ReadonlyArray<string>>([]);
  const routed = yield* Ref.make<
    ReadonlyArray<readonly [LinkRoute["to"], string]>
  >([]);
  const detached = yield* Ref.make<
    ReadonlyArray<readonly [string, ReadonlyArray<string>]>
  >([]);
  const note = (all: Ref.Ref<ReadonlyArray<string>>, line: string) =>
    Ref.update(all, (list) => [...list, line]);
  const reply = (line: string) => {
    const found = answer(line) ?? defaultAnswer(line) ?? {};
    const stdout = found.stdout ?? "";
    return {
      exitCode: found.exitCode ?? 0,
      stdout,
      stderr: found.stderr ?? "",
    };
  };
  const link = (via: LinkRoute["to"]): Link => ({
    run: (line) =>
      note(commands, line).pipe(
        Effect.zipRight(
          Ref.update(routed, (all) => [...all, [via, line] as const]),
        ),
        Effect.zipRight(during(line)),
        Effect.map((): HostResult => {
          const { exitCode, stdout, stderr } = reply(line);
          return {
            exitCode,
            stdout:
              typeof stdout === "string"
                ? stdout
                : new TextDecoder().decode(stdout),
            stderr,
          };
        }),
      ),
    stream: (line) =>
      Stream.fromEffect(
        note(commands, line).pipe(
          Effect.zipRight(
            Ref.update(routed, (all) => [...all, [via, line] as const]),
          ),
        ),
      ).pipe(
        Stream.flatMap(() => {
          const given = (answer(line) ?? defaultAnswer(line))?.events;
          if (given !== undefined) {
            return Stream.fromIterable(given);
          }
          const { exitCode, stdout } = reply(line);
          const bytes =
            typeof stdout === "string"
              ? new TextEncoder().encode(stdout)
              : stdout;
          const events: ExecEvent[] = [
            ...(bytes.length === 0 ? [] : [{ _tag: "Stdout" as const, bytes }]),
            { _tag: "Exit", code: exitCode },
          ];
          return Stream.fromIterable(events);
        }),
      ),
  });
  const openLink: OpenLink = (_ref, _paths, owner, route) =>
    note(links, `${owner.by} ${route.to}`).pipe(
      Effect.zipRight(
        route.to === "sshd" && sshdDown === true
          ? Effect.fail(
              new ProviderUnavailableError({
                provider: "namespace",
                reason:
                  "Could not connect to Sandbox ns:us:abc123def4567 over SSH (ssh exited). Try again in a minute.",
              }),
            )
          : Effect.succeed(link(route.to)),
      ),
    );
  const provider = makeNamespaceProvider({
    executor: nodeExecutor,
    fs: nodeFs,
    api,
    login: Effect.succeed({
      token: Redacted.make("token"),
      region: Option.none(),
    }),
    openLink,
    forward: (ref, port) =>
      note(forwards, `portForward ${ref.region}:${ref.name} ${port}`).pipe(
        Effect.zipRight(portForward(ref, port)),
      ),
    spawnDetached: (_provider, rel, args) =>
      Ref.update(detached, (all) => [...all, [rel, args] as const]),
    hosts: {
      linux: unusedHost("linux"),
      macos: makeMacHost({ fs: nodeFs }),
    },
  });
  return { provider, calls, commands, detached, links, routed, forwards };
});

// The Mac's own answer to `shasum -a 256 <paths>`: the pinned hashes.
const pinnedShasum = (line: string) =>
  line
    .slice("shasum -a 256 ".length)
    .split(" ")
    .map((path) => {
      const file = TOOL_BUNDLE.find((tool) => `'${tool.path}'` === path);
      return `${file?.macos?.arm64.sha256 ?? ""}  ${path.replaceAll("'", "")}\n`;
    })
    .join("");

// replayd keeps the far-future hint date proofbox wrote when no alert
// showed; when it shows one it moves the date to 30 days out.
const replaydKept = { stdout: "4000-01-01T00:00:00Z\n" };

// The Sandbox state a made Mac answers its labels read with.
const madeMacState = (line: string): Answer | undefined =>
  line.startsWith("cat /var/lib/proofbox/labels.json")
    ? {
        stdout: `${JSON.stringify({
          "proofbox.name": "abc123def4567",
          "proofbox.os": "macos",
          "proofbox.created-at": "1970-01-01T00:00:00Z",
          "proofbox.idle-seconds": "300",
          "proofbox.max-life-at": "2099-01-01T00:00:00Z",
        })}\n300\n`,
      }
    : undefined;

const defaultAnswer = (line: string): Answer | undefined =>
  line.includes("cat /etc/ssh/ssh_host_ed25519_key.pub")
    ? {
        stdout:
          "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeSshdHostKey root@mac\n",
      }
    : line.startsWith("shasum -a 256 ")
      ? { stdout: pinnedShasum(line) }
      : line.startsWith("plutil -extract")
        ? replaydKept
        : undefined;

// Three jetsam lines as the kernel logs them: one idle-daemon kill, then
// two kills of real work.
const JETSAM_LINES = [
  "2026-09-28 16:10:17.591 Df kernel[0:1cd] [com.apple.xnu:memorystatus] memorystatus: killing_idle_process pid 386 [wallpaperexportd] jetsam_reason->osr_code: 9",
  "2026-09-28 16:12:02.114 Df kernel[0:1cd] [com.apple.xnu:memorystatus] memorystatus: killing_top_process pid 901 [node] jetsam_reason->osr_code: 2",
  "2026-09-28 16:12:09.020 Df kernel[0:1cd] [com.apple.xnu:memorystatus] memorystatus: killing_specific_process pid 915 [swift-build] (per-process-limit 14)",
].join("\n");

// A test's runtime folder, gone with its scope.
const runtimeDir = scopedTempDir("proofbox-runtime-");

// The sshd host key pin create writes for a Mac.
const SSHD_PIN =
  "127.0.0.1 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeSshdHostKey\n";

// A runtime folder that knows Mac us:abc123def4567 as create left it: its OS
// file and its sshd host key pin.
const madeMacRuntime = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const runtime = yield* runtimeDir;
  yield* fs.writeFileString(join(runtime, "ns-us:abc123def4567.os"), "macos");
  yield* fs.writeFileString(
    join(runtime, "ns-us:abc123def4567.sshd-known-hosts"),
    SSHD_PIN,
  );
  return runtime;
}).pipe(Effect.provide(NodeContext.layer));

// Runs the effect on `runtime`, or on a new runtime folder when none is
// given, with captured output.
const withRuntime =
  (runtime?: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.flatMap(
      runtime === undefined ? runtimeDir : Effect.succeed(runtime),
      (dir) =>
        effect.pipe(
          Effect.withConfigProvider(
            ConfigProvider.fromMap(new Map([["PROOFBOX_RUNTIME_DIR", dir]])),
          ),
          Effect.provide(
            Layer.mergeAll(testOutput, Layer.succeed(Progress, noProgress)),
          ),
        ),
    );

const createMac = (size?: Size) => ({
  os: "macos" as const,
  idle: Duration.minutes(5),
  maxLife: Duration.hours(3),
  size,
});

// Makes a Mac behind fakes and runs one create on it; gives the Mac, what
// create returned, and the lines its link ran.
const createdMac = Effect.fn("namespaceMacosTest.createdMac")(function* (
  options: MacOptions & { readonly size?: Size } = {},
) {
  const mac = yield* makeMac(options);
  const info = yield* mac.provider.create(createMac(options.size));
  return { ...mac, info, lines: yield* Ref.get(mac.commands) };
});

// Runs one create that fails on a Mac behind fakes; gives its message, the
// API calls, the lines the link ran, and the links it opened.
const failedMacCreate = Effect.fn("namespaceMacosTest.failedMacCreate")(
  function* (options: MacOptions = {}) {
    const mac = yield* makeMac(options);
    const error = yield* Effect.flip(mac.provider.create(createMac()));
    return {
      message: error.message,
      calls: yield* callLines(mac.calls),
      lines: yield* Ref.get(mac.commands),
      links: yield* Ref.get(mac.links),
    };
  },
);

// The request the first create sent Namespace.
const createRequest = Effect.fn("namespaceMacosTest.createRequest")(
  (calls: Ref.Ref<ReadonlyArray<NamespaceCall>>) =>
    Effect.map(
      Ref.get(calls),
      (all) =>
        all.flatMap((call) =>
          call.method === "create" ? [call.args[1]] : [],
        )[0],
    ),
);

// A Mac host a create started and never finished, as ListInstances lists it.
const UNFINISHED_MAC = {
  id: "mac000000000a",
  labels: { "proofbox.os": "macos" },
  region: "us",
  createdAt: new Date("2026-10-01T07:49:00Z"),
};

describe("Namespace macOS Provider", () => {
  afterEach(cleanupEnvs);

  it.scoped("macOS create pins the sshd host key in an owner-only file", () =>
    Effect.flatMap(runtimeDir, (runtime) =>
      Effect.gen(function* () {
        // When
        yield* createdMac();
        // Then
        const pin = yield* (yield* FileSystem.FileSystem).stat(
          join(runtime, "ns-us:abc123def4567.sshd-known-hosts"),
        );
        expect(pin.mode & 0o777).toBe(0o600);
      }).pipe(Effect.provide(NodeContext.layer), withRuntime(runtime)),
    ),
  );

  it.scoped(
    "macOS create turns on sshd over the gateway, then prepares over sshd",
    () =>
      Effect.flatMap(runtimeDir, (runtime) =>
        Effect.gen(function* () {
          // When
          const mac = yield* createdMac();
          // Then
          expect(yield* Ref.get(mac.links)).toEqual([
            "cli gateway",
            "cli sshd",
          ]);
          const routed = yield* Ref.get(mac.routed);
          expect(routed[0]?.[0]).toBe("gateway");
          expect(routed[0]?.[1]).toContain(
            "sudo -n launchctl enable system/com.openssh.sshd && sudo -n launchctl bootstrap system /System/Library/LaunchDaemons/ssh.plist && sudo -n ssh-keygen -A >/dev/null && cat /etc/ssh/ssh_host_ed25519_key.pub",
          );
          const fs = yield* FileSystem.FileSystem;
          const pub = (yield* fs.readFileString(
            join(runtime, "ns-us:abc123def4567.key.pub"),
          )).trim();
          expect(routed[0]?.[1]).toContain(
            `printf '%s\\n' '${pub}' >> ~/.ssh/authorized_keys`,
          );
          expect(routed.slice(1).every(([via]) => via === "sshd")).toBe(true);
          expect(
            yield* fs.readFileString(
              join(runtime, "ns-us:abc123def4567.sshd-known-hosts"),
            ),
          ).toBe(
            "127.0.0.1 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeSshdHostKey\n",
          );
        }).pipe(Effect.provide(NodeContext.layer), withRuntime(runtime)),
      ),
  );

  it.scoped(
    "a Mac whose sshd cannot be started fails create and deletes the Sandbox",
    () =>
      Effect.gen(function* () {
        // When
        const failed = yield* failedMacCreate({
          answer: (line) =>
            line.includes("launchctl bootstrap system")
              ? {
                  exitCode: 5,
                  stderr: "Bootstrap failed: 5: Input/output error\n",
                }
              : undefined,
        });
        // Then
        expect(failed.message).toBe(
          "Sandbox ns:us:abc123def4567 failed the sshd step (sshd cannot be started); deleted the Sandbox",
        );
        expect(failed.calls).toContain("destroy us abc123def4567");
        expect(failed.links).toEqual(["cli gateway"]);
      }).pipe(withRuntime()),
  );

  it.scoped(
    "a Mac whose sshd cannot be reached fails create and deletes the Sandbox",
    () =>
      Effect.flatMap(runtimeDir, (runtime) =>
        Effect.gen(function* () {
          // When
          const failed = yield* failedMacCreate({ sshdDown: true });
          // Then
          expect(failed.message).toBe(
            "Sandbox ns:us:abc123def4567 failed the sshd step (sshd cannot be reached); deleted the Sandbox",
          );
          expect(failed.calls).toContain("destroy us abc123def4567");
          expect(
            yield* (yield* FileSystem.FileSystem).exists(
              join(runtime, "ns-us:abc123def4567.sshd-known-hosts"),
            ),
          ).toBe(false);
        }).pipe(Effect.provide(NodeContext.layer), withRuntime(runtime)),
      ),
  );
  it.scoped("every call on a made Mac opens its link through sshd", () =>
    Effect.flatMap(madeMacRuntime, (runtime) =>
      Effect.gen(function* () {
        // Given
        const mac = yield* makeMac({ answer: madeMacState });
        // When
        yield* mac.provider.get({ name: "abc123def4567", region: "us" });
        yield* mac.provider.connect({ name: "abc123def4567", region: "us" });
        // Then
        expect(yield* Ref.get(mac.links)).toEqual(["cli sshd", "keeper sshd"]);
      }).pipe(Effect.provide(NodeContext.layer), withRuntime(runtime)),
    ),
  );

  it.scoped(
    "a call on a Mac with no pinned sshd host key says an older proofbox made it",
    () =>
      Effect.flatMap(runtimeDir, (runtime) =>
        Effect.gen(function* () {
          // Given
          yield* (yield* FileSystem.FileSystem).writeFileString(
            join(runtime, "ns-us:abc123def4567.os"),
            "macos",
          );
          const mac = yield* makeMac();
          // When
          const error = yield* Effect.flip(
            mac.provider.get({ name: "abc123def4567", region: "us" }),
          );
          // Then
          expect({
            tag: error._tag,
            message: error.message,
            links: yield* Ref.get(mac.links),
          }).toEqual({
            tag: "ProviderUnavailableError",
            message:
              "Sandbox ns:us:abc123def4567 was made by an older proofbox, or on another machine, so this machine cannot reach its sshd. Delete it and create a new one. Run: proofbox delete ns:us:abc123def4567",
            links: [],
          });
        }).pipe(Effect.provide(NodeContext.layer), withRuntime(runtime)),
      ),
  );
  it.scoped("macOS create asks Namespace for a 4 CPU 7168 MB arm64 Mac", () =>
    Effect.gen(function* () {
      // When
      const mac = yield* createdMac();
      // Then
      const request = yield* createRequest(mac.calls);
      expect(request?.shape).toEqual({
        os: "macos",
        machineArch: "arm64",
        virtualCpu: 4,
        memoryMegabytes: 7168,
        selectors: [{ name: "macos.version", value: "26.x" }],
      });
      expect(request?.labels).toContainEqual({
        name: "proofbox.os",
        value: "macos",
      });
      expect(request?.labels).toContainEqual({
        name: "proofbox.size",
        value: "4x7",
      });
      expect({ name: mac.info.name, region: mac.info.region }).toEqual({
        name: "abc123def4567",
        region: "us",
      });
      expect(mac.info.os).toBe("macos");
      expect(mac.info.size).toEqual({ cpu: 4, ramGb: 7 });
    }).pipe(withRuntime()),
  );

  it.scoped(
    "macOS create --size 6x14 asks Namespace for a 6 CPU 14336 MB Mac",
    () =>
      Effect.gen(function* () {
        // When
        const mac = yield* createdMac({ size: { cpu: 6, ramGb: 14 } });
        // Then
        const request = yield* createRequest(mac.calls);
        expect(request?.shape.virtualCpu).toBe(6);
        expect(request?.shape.memoryMegabytes).toBe(14336);
      }).pipe(withRuntime()),
  );

  it.scoped("macOS create asks for idle plus 60 s and arms the Max life", () =>
    Effect.gen(function* () {
      // Given
      yield* TestClock.setTime(Duration.toMillis(Duration.zero));
      // When
      const mac = yield* createdMac();
      // Then
      const request = yield* createRequest(mac.calls);
      expect(request?.deadline).toEqual(new Date(360_000));
      expect(mac.info.idleSeconds).toBe(300);
      const expire = (yield* Ref.get(mac.detached)).find(
        ([rel]) => rel === "namespace/expire-main",
      );
      expect(expire?.[1].slice(0, 2)).toEqual(["us", "abc123def4567"]);
    }).pipe(withRuntime()),
  );

  it.scoped(
    "extend on a Mac writes the Deadline file and pushes the host",
    () =>
      Effect.flatMap(madeMacRuntime, (runtime) =>
        Effect.gen(function* () {
          // Given
          const mac = yield* makeMac();
          yield* TestClock.setTime(Duration.toMillis(Duration.zero));
          // When
          yield* mac.provider.extend(
            { name: "abc123def4567", region: "us" },
            new Date(300_000),
          );
          // Then
          expect(yield* Ref.get(mac.detached)).toContainEqual([
            "namespace/extend-main",
            ["us", "abc123def4567", "300"],
          ]);
          const lines = yield* Ref.get(mac.commands);
          expect(lines.some((line) => line.includes("/deadline"))).toBe(true);
          expect(lines.some((line) => line.includes("docker exec"))).toBe(
            false,
          );
        }).pipe(withRuntime(runtime)),
      ),
  );

  it.scoped(
    "macOS create fetches ffmpeg through nsc artifact cache-url and checks every hash",
    () =>
      Effect.gen(function* () {
        // When
        const { lines } = yield* createdMac();
        // Then
        expect(
          lines.some((line) =>
            line.includes(
              "/opt/nsc/bin/nsc artifact cache-url 'https://ffmpeg.martin-riedl.de/download/macos/arm64/1789931890_9.0.2/ffmpeg.zip'",
            ),
          ),
        ).toBe(true);
        const shasum = lines.find((line) => line.startsWith("shasum -a 256"));
        for (const tool of TOOL_BUNDLE.filter((tool) => tool.macos)) {
          expect(shasum).toContain(`'${tool.path}'`);
        }
        expect(lines.some((line) => line.includes("brew"))).toBe(false);
      }).pipe(withRuntime()),
  );

  it.scoped("a Tool bundle file with the wrong hash deletes the Mac", () =>
    Effect.gen(function* () {
      // When
      const failed = yield* failedMacCreate({
        answer: (line) =>
          line.startsWith("shasum -a 256")
            ? {
                stdout:
                  "0000000000000000000000000000000000000000000000000000000000000000  /opt/proofbox/tools/ffmpeg\n",
              }
            : undefined,
      });
      // Then
      expect(failed.message).toBe(
        "Tool bundle file /opt/proofbox/tools/ffmpeg has the wrong hash; deleted ns:us:abc123def4567. Run create again",
      );
      expect(failed.calls).toContain("destroy us abc123def4567");
    }).pipe(withRuntime()),
  );

  it.scoped(
    "macOS create fetches tools before it deletes the token and writes labels last",
    () =>
      Effect.gen(function* () {
        // When
        const { lines } = yield* createdMac();
        // Then
        const at = (text: string) =>
          lines.findIndex((line) => line.includes(text));
        // Order is the behavior here: the tool download needs the workload
        // token, so it must come before the token is deleted.
        expect(at("nsc artifact cache-url")).toBeGreaterThanOrEqual(0);
        expect(at("nsc artifact cache-url")).toBeLessThan(
          at("rm -f /var/run/nsc/token.json"),
        );
        // The check proves the delete only when it runs after it.
        expect(at("rm -f /var/run/nsc/token.json")).toBeGreaterThanOrEqual(0);
        expect(at("rm -f /var/run/nsc/token.json")).toBeLessThan(
          at("test ! -e /var/run/nsc/token.json"),
        );
        expect(lines).toContain("dscl . -authonly runner runner");
        expect(lines).toContain(
          "sudo -n launchctl asuser 501 sudo -n -u runner security unlock-keychain -p runner /Users/runner/Library/Keychains/login.keychain-db",
        );
        // The Mac is a Sandbox only once it is prepared.
        expect(at("/tmp/proofbox-test.mov")).toBeGreaterThanOrEqual(0);
        expect(at("/tmp/proofbox-test.mov")).toBeLessThan(at("labels.json"));
        // In a folder runner cannot write, so user code cannot fake a kill.
        expect(
          at(">> /var/log/proofbox-memory-kills.log"),
        ).toBeGreaterThanOrEqual(0);
      }).pipe(withRuntime()),
  );

  it.scoped(
    "macOS create clears Chrome's quarantine flag after the privacy grants",
    () =>
      Effect.gen(function* () {
        // Given
        const mac = yield* makeMac();
        // When
        yield* mac.provider.create(createMac());
        // Then
        expect(yield* Ref.get(mac.commands)).toContain(
          "[ ! -d '/Applications/Google Chrome.app' ] || sudo -n xattr -dr com.apple.quarantine '/Applications/Google Chrome.app'",
        );
      }).pipe(withRuntime()),
  );

  it.scoped(
    "macOS create refuses and deletes the Mac when the token file is still there",
    () =>
      Effect.gen(function* () {
        // When
        const failed = yield* failedMacCreate({
          answer: (line) =>
            line.includes("test ! -e /var/run/nsc/token.json")
              ? { exitCode: 3 }
              : undefined,
        });
        // Then
        expect(failed.message).toBe(
          "Sandbox ns:us:abc123def4567 can reach the Namespace workload token (the token file); deleted the host and refused the Sandbox",
        );
        expect(failed.calls).toContain("destroy us abc123def4567");
      }).pipe(withRuntime()),
  );

  it.scoped(
    "macOS create refuses and deletes the Mac when the Docker config is still there",
    () =>
      Effect.gen(function* () {
        // When
        const failed = yield* failedMacCreate({
          answer: (line) =>
            line.includes("test ! -e /Users/runner/.docker/config.json")
              ? { exitCode: 5 }
              : undefined,
        });
        // Then
        expect(failed.message).toBe(
          "Sandbox ns:us:abc123def4567 can reach the Namespace workload token (the Docker config token); deleted the host and refused the Sandbox",
        );
        expect(failed.calls).toContain("destroy us abc123def4567");
      }).pipe(withRuntime()),
  );

  it.scoped("refuses and deletes the host when the token service answers", () =>
    Effect.gen(function* () {
      // When
      const failed = yield* failedMacCreate({
        answer: (line) =>
          line.includes("169.254.169.42") ? { exitCode: 4 } : undefined,
      });
      // Then
      expect(failed.message).toBe(
        "Sandbox ns:us:abc123def4567 can reach the Namespace workload token (the token service); deleted the host and refused the Sandbox",
      );
    }).pipe(withRuntime()),
  );

  it.scoped("the macOS token check is one host call", () =>
    Effect.gen(function* () {
      // When
      const { lines } = yield* createdMac();
      // Then
      expect(
        lines.filter(
          (line) =>
            line.includes("test ! -e") || line.includes("169.254.169.42"),
        ).length,
      ).toBe(1);
    }).pipe(withRuntime()),
  );

  it.scoped("macOS create shows its setup as one line, preparing the Mac", () =>
    Effect.gen(function* () {
      // When
      yield* createdMac().pipe(Effect.provide(Progress.Default));
      // Then
      const output = yield* CapturedOutput;
      const err = Chunk.join(yield* Ref.get(output.err), "");
      expect(err).toContain(
        "proofbox: starting sshd\nproofbox: preparing the Mac\nproofbox: taking a test screenshot and capture\n",
      );
    }).pipe(withRuntime()),
  );

  it.scoped(
    "a login that rejects runner fails create and deletes the Mac",
    () =>
      Effect.gen(function* () {
        // When
        const failed = yield* failedMacCreate({
          answer: (line) =>
            line.includes("dscl . -authonly") ? { exitCode: 1 } : undefined,
        });
        // Then
        expect(failed.message).toBe(
          "Sandbox ns:us:abc123def4567 failed the macOS prepare check (the login password is not runner); deleted the Mac",
        );
        expect(failed.calls).toContain("destroy us abc123def4567");
      }).pipe(withRuntime()),
  );

  it.scoped(
    "a login keychain that rejects runner fails create and deletes the Mac",
    () =>
      Effect.gen(function* () {
        // When
        const failed = yield* failedMacCreate({
          answer: (line) =>
            line.includes("unlock-keychain") ? { exitCode: 51 } : undefined,
        });
        // Then
        expect(failed.message).toBe(
          "Sandbox ns:us:abc123def4567 failed the macOS prepare check (the login keychain does not unlock with runner); deleted the Mac",
        );
        expect(failed.calls).toContain("destroy us abc123def4567");
      }).pipe(withRuntime()),
  );

  it.scoped(
    "a Chrome quarantine flag that cannot be cleared fails create and deletes the Mac",
    () =>
      Effect.gen(function* () {
        // When
        const failed = yield* failedMacCreate({
          answer: (line) =>
            line.includes("com.apple.quarantine") ? { exitCode: 1 } : undefined,
        });
        // Then
        expect(failed.message).toBe(
          "Sandbox ns:us:abc123def4567 failed the macOS prepare check (Chrome's quarantine flag cannot be cleared); deleted the Mac",
        );
        expect(failed.calls).toContain("destroy us abc123def4567");
      }).pipe(withRuntime()),
  );

  it.scoped("a blocked test screenshot fails create and deletes the Mac", () =>
    Effect.gen(function* () {
      // When
      const failed = yield* failedMacCreate({
        answer: (line) =>
          line.includes("/tmp/proofbox-test.png") ? { exitCode: 1 } : undefined,
      });
      // Then
      expect(failed.message).toBe(
        "Sandbox ns:us:abc123def4567 failed the macOS prepare check (the test screenshot is blocked); deleted the Mac",
      );
      expect(failed.calls).toContain("destroy us abc123def4567");
    }).pipe(withRuntime()),
  );

  it.scoped(
    "macOS create turns off display sleep before the test screenshot",
    () =>
      Effect.gen(function* () {
        // When
        const { lines } = yield* createdMac();
        // Then
        const at = (text: string) =>
          lines.findIndex((line) => line.includes(text));
        const pmset = at("sudo -n pmset -a displaysleep 0 sleep 0 disksleep 0");
        expect(pmset).toBeGreaterThanOrEqual(0);
        // Order is the behavior: a sleeping display gives black screenshots.
        expect(pmset).toBeLessThan(at("screencapture"));
      }).pipe(withRuntime()),
  );

  it.scoped(
    "a Mac whose display can still sleep fails create and deletes the Mac",
    () =>
      Effect.gen(function* () {
        // When
        const failed = yield* failedMacCreate({
          answer: (line) =>
            line.includes("pmset -a") ? { exitCode: 1 } : undefined,
        });
        // Then
        expect(failed.message).toBe(
          "Sandbox ns:us:abc123def4567 failed the macOS prepare check (the display can still sleep); deleted the Mac",
        );
        expect(failed.calls).toContain("destroy us abc123def4567");
      }).pipe(withRuntime()),
  );

  const PngHead = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);

  it.scoped(
    "a blocked test capture fails create, saves the screen, and deletes the Mac",
    () =>
      Effect.flatMap(runtimeDir, (runtime) =>
        Effect.gen(function* () {
          // When
          const failed = yield* failedMacCreate({
            answer: (line) =>
              line.includes("/tmp/proofbox-test.mov")
                ? { exitCode: 1 }
                : line.includes("/tmp/proofbox-fail.png")
                  ? { stdout: PngHead }
                  : undefined,
          });
          // Then
          const saved = join(runtime, "ns-abc123def4567-prepare.png");
          expect(failed.message).toBe(
            `Sandbox ns:us:abc123def4567 failed the macOS prepare check (the test capture is blocked); saved the screen to ${saved} and deleted the Mac`,
          );
          const png = yield* (yield* FileSystem.FileSystem).readFile(saved);
          expect(new Uint8Array(png)).toEqual(PngHead);
          expect(failed.calls).toContain("destroy us abc123def4567");
        }).pipe(Effect.provide(NodeContext.layer), withRuntime(runtime)),
      ),
  );

  it.scoped(
    "a blocked test capture whose screen cannot be saved names no screenshot",
    () =>
      Effect.gen(function* () {
        // When: the saving screencapture is blocked too
        const failed = yield* failedMacCreate({
          answer: (line) =>
            line.includes("/tmp/proofbox-test.mov")
              ? { exitCode: 1 }
              : line.includes("/tmp/proofbox-fail.png")
                ? { exitCode: 1 }
                : undefined,
        });
        // Then
        expect(failed.message).toBe(
          "Sandbox ns:us:abc123def4567 failed the macOS prepare check (the test capture is blocked); deleted the Mac",
        );
        expect(failed.calls).toContain("destroy us abc123def4567");
      }).pipe(withRuntime()),
  );

  it.scoped(
    "a test capture that hangs names the alert, saves the screen, and deletes the Mac",
    () =>
      Effect.flatMap(runtimeDir, (runtime) =>
        Effect.gen(function* () {
          // When: the capture is killed by its 15 s timer
          const failed = yield* failedMacCreate({
            answer: (line) =>
              line.includes("/tmp/proofbox-test.mov")
                ? { exitCode: 137 }
                : line.includes("/tmp/proofbox-fail.png")
                  ? { stdout: PngHead }
                  : undefined,
          });
          // Then
          const saved = join(runtime, "ns-abc123def4567-prepare.png");
          expect(failed.message).toBe(
            `Sandbox ns:us:abc123def4567 failed the macOS prepare check (an alert is on screen); saved the screen to ${saved} and deleted the Mac`,
          );
          expect(failed.calls).toContain("destroy us abc123def4567");
        }).pipe(withRuntime(runtime)),
      ),
  );

  it.scoped(
    "a replayd alert at the test capture names the alert, saves the screen, and deletes the Mac",
    () =>
      Effect.flatMap(runtimeDir, (runtime) =>
        Effect.gen(function* () {
          // When: replayd showed its alert and moved the hint date
          const failed = yield* failedMacCreate({
            answer: (line) =>
              line.startsWith("plutil -extract")
                ? { stdout: "2026-10-28T17:49:21Z\n" }
                : line.includes("/tmp/proofbox-fail.png")
                  ? { stdout: PngHead }
                  : undefined,
          });
          // Then
          const saved = join(runtime, "ns-abc123def4567-prepare.png");
          expect(failed.message).toBe(
            `Sandbox ns:us:abc123def4567 failed the macOS prepare check (an alert is on screen); saved the screen to ${saved} and deleted the Mac`,
          );
          expect(failed.calls).toContain("destroy us abc123def4567");
        }).pipe(withRuntime(runtime)),
      ),
  );

  it.scoped(
    "a blocked Apple Event to System Events fails create, saves the screen, and deletes the Mac",
    () =>
      Effect.flatMap(runtimeDir, (runtime) =>
        Effect.gen(function* () {
          // When: the check is killed by its 10 s timer
          const failed = yield* failedMacCreate({
            answer: (line) =>
              line.includes('tell application "System Events"')
                ? { exitCode: 137 }
                : line.includes("/tmp/proofbox-fail.png")
                  ? { stdout: PngHead }
                  : undefined,
          });
          // Then
          const saved = join(runtime, "ns-abc123def4567-prepare.png");
          expect(failed.message).toBe(
            `Sandbox ns:us:abc123def4567 failed the macOS prepare check (Apple Events to System Events are blocked); saved the screen to ${saved} and deleted the Mac`,
          );
          expect(failed.calls).toContain("destroy us abc123def4567");
          const lines = failed.lines;
          expect(lines.some((line) => line.includes("labels.json"))).toBe(
            false,
          );
        }).pipe(withRuntime(runtime)),
      ),
  );

  it.scoped(
    "macOS create checks Apple Events to System Events after the grant",
    () =>
      Effect.gen(function* () {
        // When
        const { lines } = yield* createdMac();
        // Then
        const at = (text: string) =>
          lines.findIndex((line) => line.includes(text));
        expect(at("kTCCServiceAppleEvents")).toBeGreaterThanOrEqual(0);
        // Order is the behavior: with no grant, the check waits on a dialog
        // until its timer kills it.
        expect(at("kTCCServiceAppleEvents")).toBeLessThan(
          at('tell application "System Events"'),
        );
      }).pipe(withRuntime()),
  );

  it.scoped(
    "macOS create refuses and deletes the Mac when the RAM disk cannot be made",
    () =>
      Effect.gen(function* () {
        // When
        const failed = yield* failedMacCreate({
          answer: (line) =>
            line.includes("hdiutil attach -nomount ram://16384")
              ? { exitCode: 1 }
              : undefined,
        });
        // Then
        expect(failed.message).toBe(
          "Sandbox ns:us:abc123def4567 failed the macOS prepare check (the Secrets RAM disk cannot be made); deleted the Mac",
        );
        expect(failed.calls).toContain("destroy us abc123def4567");
        const lines = failed.lines;
        expect(lines.some((line) => line.includes("labels.json"))).toBe(false);
      }).pipe(withRuntime()),
  );

  it.scoped("macOS create restarts replayd before the test capture", () =>
    Effect.gen(function* () {
      // When
      const { lines } = yield* createdMac();
      // Then
      const restart = lines.findIndex((line) =>
        line.includes("killall -9 replayd"),
      );
      const capture = lines.findIndex((line) =>
        line.includes("/tmp/proofbox-test.png"),
      );
      expect(restart).toBeGreaterThanOrEqual(0);
      // Order is the behavior: the restart makes replayd read the saved
      // approval, so the capture shows no alert.
      expect(restart).toBeLessThan(capture);
    }).pipe(withRuntime()),
  );

  it.scoped(
    "macOS create grants sshd Apple Events to System Events, Terminal, and Finder",
    () =>
      Effect.gen(function* () {
        // When
        const { lines } = yield* createdMac();
        // Then
        const grants = lines.filter((line) =>
          line.includes("kTCCServiceAppleEvents"),
        );
        expect(grants).toHaveLength(1);
        const grant = grants[0] ?? "";
        expect(
          grant.startsWith(
            "sudo -n sqlite3 '/Users/runner/Library/Application Support/com.apple.TCC/TCC.db' ",
          ),
        ).toBe(true);
        expect(grant).toContain("com.apple.systemevents");
        expect(grant).toContain("com.apple.Terminal");
        expect(grant).toContain("com.apple.finder");
        expect(grant).toContain("indirect_object_identifier_type");
        expect(grant.replaceAll("'\\''", "'")).toContain(
          "('kTCCServiceAppleEvents', '/usr/libexec/sshd-keygen-wrapper', 1, 2, 4, 1, 0, 'com.apple.systemevents', 0,",
        );
        const screen = lines.find((line) =>
          line.includes("kTCCServiceScreenCapture"),
        );
        expect(
          screen?.startsWith(
            "sudo -n sqlite3 '/Library/Application Support/com.apple.TCC/TCC.db' ",
          ),
        ).toBe(true);
      }).pipe(withRuntime()),
  );

  it.scoped(
    "macOS create grants screen and input access to the three sshd programs",
    () =>
      Effect.gen(function* () {
        // When
        const { lines } = yield* createdMac();
        // Then
        const grants = lines.filter((line) =>
          line.includes("kTCCServiceScreenCapture"),
        );
        expect(grants).toHaveLength(1);
        const grant = grants[0] ?? "";
        expect(
          grant.startsWith(
            "sudo -n sqlite3 '/Library/Application Support/com.apple.TCC/TCC.db' ",
          ),
        ).toBe(true);
        for (const program of [
          "/usr/libexec/sshd-session",
          "/usr/libexec/sshd-keygen-wrapper",
          "/usr/sbin/sshd",
        ]) {
          for (const service of [
            "kTCCServiceScreenCapture",
            "kTCCServiceAccessibility",
            "kTCCServicePostEvent",
          ]) {
            expect(grant.replaceAll("'\\''", "'")).toContain(
              `('${service}', '${program}', 1, 2, 4, 1, 'UNUSED', 0,`,
            );
          }
          const events =
            lines.find((line) => line.includes("kTCCServiceAppleEvents")) ?? "";
          for (const target of [
            "com.apple.systemevents",
            "com.apple.Terminal",
            "com.apple.finder",
          ]) {
            expect(events.replaceAll("'\\''", "'")).toContain(
              `('kTCCServiceAppleEvents', '${program}', 1, 2, 4, 1, 0, '${target}', 0,`,
            );
          }
        }
        expect(
          lines.some((line) => line.includes("/opt/namespace/vmguest")),
        ).toBe(false);
      }).pipe(withRuntime()),
  );

  it.scoped("macOS create pre-answers replayd for sshd-keygen-wrapper", () =>
    Effect.gen(function* () {
      // When
      const { lines } = yield* createdMac();
      // Then
      const approval = lines.find((line) =>
        line.includes("kScreenCaptureApprovalLastAlerted"),
      );
      expect(approval).toContain(
        "plutil -insert /usr/libexec/sshd-keygen-wrapper -dictionary",
      );
      expect(approval).toContain(
        "plutil -insert /usr/libexec/sshd-keygen-wrapper.kScreenCapturePrivacyHintDate -date 4000-01-01T00:00:00Z",
      );
      expect(lines).toContain(
        "plutil -extract '/usr/libexec/sshd-keygen-wrapper.kScreenCapturePrivacyHintDate' raw '/Users/runner/Library/Group Containers/group.com.apple.replayd/ScreenCaptureApprovals.plist'",
      );
    }).pipe(withRuntime()),
  );

  it.scoped(
    "a failed Apple Events grant fails create at preparing the Mac",
    () =>
      Effect.gen(function* () {
        // When
        const failed = yield* failedMacCreate({
          answer: (line) =>
            line.includes("kTCCServiceAppleEvents")
              ? { exitCode: 1, stderr: "Error: unable to open database file\n" }
              : undefined,
        }).pipe(Effect.provide(Progress.Default));
        // Then
        expect(failed.message).toBe(
          "Provider namespace failed: granting Apple Events failed on the Mac: Error: unable to open database file",
        );
        const output = yield* CapturedOutput;
        const err = Chunk.join(yield* Ref.get(output.err), "");
        expect(err).toBe(
          "proofbox: starting sshd\nproofbox: preparing the Mac\n",
        );
        expect(failed.calls).toContain("destroy us abc123def4567");
      }).pipe(withRuntime()),
  );

  it.scoped(
    "a Mac whose prepare outlasts the idle time gets its Deadline from the end of prepare",
    () =>
      Effect.gen(function* () {
        // Given
        yield* TestClock.setTime(Duration.toMillis(Duration.zero));
        // When: the Tool bundle check takes 10 minutes, past idle plus 60 s
        const mac = yield* createdMac({
          during: (line) =>
            line.startsWith("shasum -a 256")
              ? TestClock.adjust(Duration.minutes(10))
              : Effect.void,
        });
        // Then
        expect(mac.info.createdAt.toISOString()).toBe(
          "1970-01-01T00:00:00.000Z",
        );
        expect(mac.info.deadline.toISOString()).toBe(
          "1970-01-01T00:16:00.000Z",
        );
        expect(mac.lines.find((line) => line.includes("/deadline"))).toContain(
          "960",
        );
      }).pipe(withRuntime()),
  );

  it.scoped("a prep limit that runs out names each part still running", () =>
    Effect.gen(function* () {
      // Given: a RAM disk and a login check that never end
      const atLastLine = yield* Queue.unbounded<string>();
      const stuckLines = ["hdiutil attach", "dscl . -authonly"];
      const lastLines = ["169.254.169.42", "log stream", "pmset -a"];
      const creating = yield* Effect.fork(
        failedMacCreate({
          during: (line) =>
            [...stuckLines, ...lastLines].some((part) => line.includes(part))
              ? Queue.offer(atLastLine, line).pipe(
                  Effect.zipRight(
                    stuckLines.some((part) => line.includes(part))
                      ? Effect.never
                      : Effect.void,
                  ),
                )
              : Effect.void,
        }).pipe(
          Effect.withConfigProvider(
            ConfigProvider.fromMap(
              new Map([
                ["PROOFBOX_RUNTIME_DIR", yield* runtimeDir],
                ["PROOFBOX_NS_PREPARE_TIMEOUT", "1s"],
              ]),
            ),
          ),
        ),
      );
      yield* Queue.takeN(atLastLine, stuckLines.length + lastLines.length);
      // When
      yield* TestClock.adjust(Duration.seconds(1));
      // Then
      const failed = yield* Fiber.join(creating);
      expect(failed.message).toBe(
        "Namespace did not prepare the host in 1s (stuck at: making the Secrets RAM disk, checking the login password); deleted the host. Try again",
      );
      expect(failed.calls).toContain("destroy us abc123def4567");
    }).pipe(withRuntime()),
  );

  it.scoped("the host kill count skips idle-daemon kills", () =>
    Effect.gen(function* () {
      // Given
      const log = join(yield* runtimeDir, "memory-kills.log");
      yield* (yield* FileSystem.FileSystem).writeFileString(
        log,
        `${JETSAM_LINES}\n`,
      );
      // When
      const count = yield* Command.string(
        Command.make("sh", "-c", macKillCount(log)),
      );
      // Then
      expect(count).toBe("2\n");
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("a warm exec on a Mac makes one call over the link", () =>
    Effect.flatMap(madeMacRuntime, (runtime) => {
      const text = (bytes: string): ExecEvent => ({
        _tag: "Stderr",
        bytes: new TextEncoder().encode(bytes),
      });
      return Effect.gen(function* () {
        // Given
        const mac = yield* makeMac({
          answer: (line) =>
            madeMacState(line) ??
            (line.endsWith(` ${shellJoin(["sw_vers", "-productVersion"])}`)
              ? {
                  events: [
                    text(CHECKS_START),
                    {
                      _tag: "Stdout",
                      bytes: new TextEncoder().encode("26.0\n"),
                    },
                    text(checksTrailer(1, 1)),
                    { _tag: "Exit", code: 0 },
                  ],
                }
              : undefined),
        });
        const connection = yield* mac.provider.connect({
          name: "abc123def4567",
          region: "us",
        });
        const before = (yield* Ref.get(mac.commands)).length;
        // When
        const events = yield* Stream.runCollect(
          runCommand(connection, ["sw_vers", "-productVersion"]),
        );
        // Then
        expect(
          [...events].map((event) =>
            event._tag === "Exit"
              ? event
              : {
                  _tag: event._tag,
                  text: new TextDecoder().decode(event.bytes),
                },
          ),
        ).toEqual([
          { _tag: "Stdout", text: "26.0\n" },
          { _tag: "Exit", code: 0, kills: { before: 1, after: 1 } },
        ]);
        const lines = (yield* Ref.get(mac.commands)).slice(before);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain("launchctl asuser 501");
        // The watcher starts again if it stopped, so the command is watched.
        expect(lines[0]).toContain("/var/run/proofbox-memory-watch.pid");
      }).pipe(Effect.provide(NodeContext.layer), withRuntime(runtime));
    }),
  );

  it.scoped(
    "a Mac Live view sets the VNC password and forwards port 5900",
    () =>
      Effect.gen(function* () {
        // Given: the VNC password script prints the settled password
        const mac = yield* createdMac({
          answer: (line) =>
            line.includes("-setvnclegacy")
              ? { stdout: "Xy7kQ2mA\n" }
              : undefined,
          portForward: () =>
            Effect.succeed({ port: 50123, gone: Effect.never }),
        });
        // When
        const liveView = mac.provider.liveView;
        const view = yield* liveView === undefined
          ? Effect.die("no liveView")
          : liveView({ name: "abc123def4567", region: "us" });
        // Then
        expect(view.address).toBe("127.0.0.1:50123");
        expect(view.password).toBe("Xy7kQ2mA");
        expect(yield* Ref.get(mac.forwards)).toContain(
          "portForward us:abc123def4567 5900",
        );
      }).pipe(Effect.scoped, withRuntime()),
  );

  it.scoped("closing the last Mac Live view turns VNC off", () =>
    Effect.gen(function* () {
      // Given: the VNC password script prints the settled password
      const mac = yield* createdMac({
        answer: (line) =>
          line.includes("-setvnclegacy") ? { stdout: "Xy7kQ2mA\n" } : undefined,
        portForward: () => Effect.succeed({ port: 50123, gone: Effect.never }),
      });
      // When: a Live view opens and its scope closes
      const liveView = mac.provider.liveView;
      yield* (
        liveView === undefined
          ? Effect.die("no liveView")
          : liveView({ name: "abc123def4567", region: "us" })
      ).pipe(Effect.scoped);
      // Then
      const lines = yield* Ref.get(mac.commands);
      const last = lines.at(-1);
      expect(last).toContain('rm -f "$L/$1"');
      expect(last).toContain("kickstart -deactivate");
    }).pipe(withRuntime()),
  );

  it("exec on a Mac from another machine exits 125 without opening the gateway", async () => {
    // When: the API labels the Mac, but this machine has no local files.
    const run = await runOnFakeNamespace(listsOneMac, [
      "exec",
      "ns:us:abc123def4567",
      "--",
      "true",
    ]);
    // Then
    expect(run.result).toEqual({
      stdout: "",
      stderr:
        "Sandbox ns:us:abc123def4567 was made by an older proofbox, or on another machine, so this machine cannot reach its sshd. Delete it and create a new one. Run: proofbox delete ns:us:abc123def4567\n",
      exitCode: 125,
    });
    expect(run.calls.some((call) => call.method === "ListInstances")).toBe(
      true,
    );
    expect(run.calls.some((call) => call.method === "GetSSHConfig")).toBe(
      false,
    );
  });

  it.scoped("a local Mac OS file needs no API lookup", () =>
    Effect.flatMap(runtimeDir, (runtime) =>
      Effect.gen(function* () {
        // Given: this machine knows it is a Mac but has no sshd pin.
        const mac = yield* makeMac();
        yield* (yield* FileSystem.FileSystem).writeFileString(
          join(runtime, "ns-us:abc123def4567.os"),
          "macos\n",
        );
        // When
        const error = yield* mac.provider
          .get({ name: "abc123def4567", region: "us" })
          .pipe(Effect.flip);
        // Then
        expect(error).toBeInstanceOf(ProviderUnavailableError);
        expect(error.message).toContain(
          "was made by an older proofbox, or on another machine",
        );
        expect(yield* Ref.get(mac.calls)).toEqual([]);
      }).pipe(Effect.provide(NodeContext.layer), withRuntime(runtime)),
    ),
  );

  it.scoped("list names a Mac host with no Sandbox state as unfinished", () =>
    Effect.gen(function* () {
      // Given: a Mac host whose state file was never written
      const fs = yield* FileSystem.FileSystem;
      const files = yield* hostFiles({
        prefix: "ns",
        region: "us",
        name: "mac000000000a",
      });
      yield* fs.writeFileString(files.sshdKnownHosts, SSHD_PIN);
      const mac = yield* makeMac({
        answer: () => ({
          exitCode: 1,
          stderr: "cat: /var/proofbox/labels.json: No such file or directory",
        }),
        instances: [UNFINISHED_MAC],
      });
      // When
      const listed = yield* mac.provider.list;
      // Then
      expect({ infos: listed.infos, unfinished: listed.unfinished }).toEqual({
        infos: [],
        unfinished: [
          {
            name: "mac000000000a",
            region: "us",
            os: "macos",
            createdAt: new Date("2026-10-01T07:49:00Z"),
          },
        ],
      });
    }).pipe(Effect.provide(NodeContext.layer), withRuntime()),
  );

  it.scoped("list names a Mac with no pinned sshd host key as unreached", () =>
    Effect.gen(function* () {
      // Given
      const mac = yield* makeMac({ instances: [UNFINISHED_MAC] });
      // When
      const listed = yield* mac.provider.list;
      // Then
      expect({
        infos: listed.infos,
        unreached: listed.unreached,
        commands: yield* Ref.get(mac.commands),
      }).toEqual({
        infos: [],
        unreached: [
          {
            where: "Namespace region us",
            reason:
              "Sandbox ns:us:mac000000000a was made by an older proofbox, or on another machine, so this machine cannot reach its sshd. Delete it and create a new one. Run: proofbox delete ns:us:mac000000000a",
          },
        ],
        commands: [],
      });
    }).pipe(withRuntime()),
  );

  it.scoped(
    "list names a host Namespace is still starting without reading it",
    () =>
      Effect.gen(function* () {
        // Given: Namespace still makes the Mac host; the link notes each read
        const mac = yield* makeMac({
          instances: [{ ...UNFINISHED_MAC, starting: true }],
        });
        // When
        const listed = yield* mac.provider.list;
        // Then
        expect({
          unfinished: listed.unfinished,
          commands: yield* Ref.get(mac.commands),
        }).toEqual({
          unfinished: [
            {
              name: "mac000000000a",
              region: "us",
              os: "macos",
              createdAt: new Date("2026-10-01T07:49:00Z"),
            },
          ],
          commands: [],
        });
      }).pipe(withRuntime()),
  );
});
