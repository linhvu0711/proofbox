import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeContext } from "@effect/platform-node";
import { it } from "@effect/vitest";
import {
  Chunk,
  ConfigProvider,
  Duration,
  Effect,
  Layer,
  Option,
  Redacted,
  Ref,
  Stream,
  TestClock,
} from "effect";
import { describe, expect } from "vitest";
import { CHECKS_START, runCommand } from "../src/command-checks.ts";
import { ProviderUnavailableError } from "../src/errors.ts";
import { keeperPaths } from "../src/keeper/paths.ts";
import { macKillCount, makeMacHost } from "../src/namespace/mac-host.ts";
import type {
  CreateReq,
  InstanceListed,
  NamespaceApi,
} from "../src/namespace/namespace-api.ts";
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
import { TOOL_BUNDLE } from "../src/tool-bundle.ts";
import { checksTrailer } from "./support/checks.ts";
import { cleanupEnvs, makeEnv, runCli } from "./support/cli.ts";
import { nodeExecutor } from "./support/executor.ts";
import { startFakeNamespace, TENANT_1 } from "./support/fake-namespace-api.ts";
import { unusedHost } from "./support/namespace-hosts.ts";
import { nodeFs } from "./support/node-fs.ts";
import { CapturedOutput, testOutput } from "./support/output.ts";

type CreateRequest = CreateReq;

interface Answer {
  readonly exitCode?: number;
  readonly stdout?: string | Uint8Array;
  readonly stderr?: string;
  // What a `stream` call sends, in place of its stdout and exit code.
  readonly events?: ReadonlyArray<ExecEvent>;
}

// A Namespace Mac behind fakes: the Compute API records its calls, the
// Link records each command line it runs and answers it from `answer`
// (exit 0 by default).
const makeMac = (
  answer: (line: string) => Answer | undefined = () => undefined,
  // Runs as the Link runs a line, e.g. to let a step take time.
  during: (line: string) => Effect.Effect<void> = () => Effect.void,
  // The ssh forward a Mac Live view asks for; `calls` still notes it.
  portForward: SshForward = () => Effect.die("unused"),
  sshdDown?: true,
  // The hosts the Compute API lists, each under its labels and region.
  instances: ReadonlyArray<InstanceListed & { readonly region?: string }> = [],
) =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<ReadonlyArray<string>>([]);
    const requests = yield* Ref.make<ReadonlyArray<CreateRequest>>([]);
    const commands = yield* Ref.make<ReadonlyArray<string>>([]);
    const links = yield* Ref.make<ReadonlyArray<string>>([]);
    const routed = yield* Ref.make<
      ReadonlyArray<readonly [LinkRoute["to"], string]>
    >([]);
    const detached = yield* Ref.make<
      ReadonlyArray<readonly [string, ReadonlyArray<string>]>
    >([]);
    const note = (all: Ref.Ref<ReadonlyArray<string>>, line: string) =>
      Ref.update(all, (list) => [...list, line]);
    const api: NamespaceApi = {
      create: (region, req) =>
        Ref.update(requests, (all) => [...all, req]).pipe(
          Effect.zipRight(note(calls, `create ${region}`)),
          Effect.as("abc123def4567"),
        ),
      wait: (region, instanceId) => note(calls, `wait ${region} ${instanceId}`),
      destroy: (region, instanceId) =>
        note(calls, `destroy ${region} ${instanceId}`),
      extend: (region, instanceId) =>
        note(calls, `extend ${region} ${instanceId}`),
      list: (region, labels) =>
        note(calls, `list ${region}`).pipe(
          Effect.as(
            instances.filter(
              (instance) =>
                (instance.region === undefined || instance.region === region) &&
                labels.every(
                  (label) => instance.labels[label.name] === label.value,
                ),
            ),
          ),
        ),
      sshConfig: () => Effect.die("unused"),
      ensureImageExpiry: () => Effect.die("unused"),
      checkToken: () => Effect.die("unused"),
      makeToken: () => Effect.die("unused"),
    };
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
      ssh: [],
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
                  : Buffer.from(stdout).toString("utf8"),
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
              ...(bytes.length === 0
                ? []
                : [{ _tag: "Stdout" as const, bytes }]),
              { _tag: "Exit", code: exitCode },
            ];
            return Stream.fromIterable(events);
          }),
        ),
    });
    const openLink: OpenLink = (_ref, _paths, owner, route) =>
      note(links, `${owner} ${route.to}`).pipe(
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
        note(calls, `portForward ${ref.region}:${ref.name} ${port}`).pipe(
          Effect.zipRight(portForward(ref, port)),
        ),
      spawnDetached: (_provider, rel, args) =>
        Ref.update(detached, (all) => [...all, [rel, args] as const]),
      hosts: {
        linux: unusedHost("linux"),
        macos: makeMacHost({ fs: nodeFs }),
      },
    });
    return { provider, calls, requests, commands, detached, links, routed };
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

const runtimeDir = () => mkdtempSync(join(tmpdir(), "proofbox-runtime-"));

const withRuntime =
  (runtime: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.withConfigProvider(
        ConfigProvider.fromMap(new Map([["PROOFBOX_RUNTIME_DIR", runtime]])),
      ),
      Effect.provide(
        Layer.mergeAll(
          testOutput,
          Layer.succeed(
            Progress,
            new Progress({
              step: (_label, effect) => effect,
              warn: () => Effect.void,
              note: () => Effect.void,
              done: () => Effect.void,
              hint: () => Effect.void,
            }),
          ),
        ),
      ),
    );

const createMac = (size?: { cpu: number; ramGb: number }) => ({
  os: "macos" as const,
  idle: Duration.minutes(5),
  maxLife: Duration.hours(3),
  size,
});

// A Mac host a create started and never finished, as ListInstances lists it.
const UNFINISHED_MAC = {
  id: "mac000000000a",
  labels: { "proofbox.os": "macos" },
  region: "us",
  createdAt: new Date("2026-10-01T07:49:00Z"),
};

describe("Namespace macOS Provider", () => {
  it.effect("macOS create pins the sshd host key in an owner-only file", () => {
    const runtime = runtimeDir();
    return Effect.gen(function* () {
      // Given
      const mac = yield* makeMac();
      // When
      yield* mac.provider.create(createMac());
      // Then
      expect(
        statSync(join(runtime, "ns-us:abc123def4567.sshd-known-hosts")).mode &
          0o777,
      ).toBe(0o600);
    }).pipe(withRuntime(runtime));
  });

  it.effect(
    "macOS create turns on sshd over the gateway, then prepares over sshd",
    () => {
      const runtime = runtimeDir();
      return Effect.gen(function* () {
        // Given
        const mac = yield* makeMac();
        // When
        yield* mac.provider.create(createMac());
        // Then
        expect(yield* Ref.get(mac.links)).toEqual(["cli gateway", "cli sshd"]);
        const routed = yield* Ref.get(mac.routed);
        expect(routed[0]?.[0]).toBe("gateway");
        expect(routed[0]?.[1]).toContain(
          "sudo -n launchctl enable system/com.openssh.sshd && sudo -n launchctl bootstrap system /System/Library/LaunchDaemons/ssh.plist && sudo -n ssh-keygen -A >/dev/null && cat /etc/ssh/ssh_host_ed25519_key.pub",
        );
        const pub = readFileSync(
          join(runtime, "ns-us:abc123def4567.key.pub"),
          "utf8",
        ).trim();
        expect(routed[0]?.[1]).toContain(
          `printf '%s\\n' '${pub}' >> ~/.ssh/authorized_keys`,
        );
        expect(routed.slice(1).every(([via]) => via === "sshd")).toBe(true);
        expect(
          readFileSync(
            join(runtime, "ns-us:abc123def4567.sshd-known-hosts"),
            "utf8",
          ),
        ).toBe(
          "127.0.0.1 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeSshdHostKey\n",
        );
      }).pipe(withRuntime(runtime));
    },
  );

  it.effect(
    "a Mac whose sshd cannot be started fails create and deletes the Sandbox",
    () =>
      Effect.gen(function* () {
        // Given
        const mac = yield* makeMac((line) =>
          line.includes("launchctl bootstrap system")
            ? {
                exitCode: 5,
                stderr: "Bootstrap failed: 5: Input/output error\n",
              }
            : undefined,
        );
        // When
        const error = yield* Effect.flip(mac.provider.create(createMac()));
        // Then
        expect(error.message).toBe(
          "Sandbox ns:us:abc123def4567 failed the sshd step (sshd cannot be started); deleted the Sandbox",
        );
        expect(yield* Ref.get(mac.calls)).toContain("destroy us abc123def4567");
        expect(yield* Ref.get(mac.links)).toEqual(["cli gateway"]);
      }).pipe(withRuntime(runtimeDir())),
  );

  it.effect(
    "a Mac whose sshd cannot be reached fails create and deletes the Sandbox",
    () => {
      const runtime = runtimeDir();
      return Effect.gen(function* () {
        // Given
        const mac = yield* makeMac(undefined, undefined, undefined, true);
        // When
        const error = yield* Effect.flip(mac.provider.create(createMac()));
        // Then
        expect(error.message).toBe(
          "Sandbox ns:us:abc123def4567 failed the sshd step (sshd cannot be reached); deleted the Sandbox",
        );
        expect(yield* Ref.get(mac.calls)).toContain("destroy us abc123def4567");
        expect(
          existsSync(join(runtime, "ns-us:abc123def4567.sshd-known-hosts")),
        ).toBe(false);
      }).pipe(withRuntime(runtime));
    },
  );
  it.scoped("every call on a made Mac opens its link through sshd", () => {
    const runtime = runtimeDir();
    writeFileSync(join(runtime, "ns-us:abc123def4567.os"), "macos");
    writeFileSync(
      join(runtime, "ns-us:abc123def4567.sshd-known-hosts"),
      "127.0.0.1 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeSshdHostKey\n",
    );
    return Effect.gen(function* () {
      // Given
      const mac = yield* makeMac((line) =>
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
          : undefined,
      );
      // When
      yield* mac.provider.get({ name: "abc123def4567", region: "us" });
      yield* mac.provider.connect({ name: "abc123def4567", region: "us" });
      // Then
      expect(yield* Ref.get(mac.links)).toEqual(["cli sshd", "keeper sshd"]);
    }).pipe(Effect.provide(NodeContext.layer), withRuntime(runtime));
  });

  it.effect(
    "a call on a Mac with no pinned sshd host key says an older proofbox made it",
    () => {
      const runtime = runtimeDir();
      writeFileSync(join(runtime, "ns-us:abc123def4567.os"), "macos");
      return Effect.gen(function* () {
        // Given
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
      }).pipe(withRuntime(runtime));
    },
  );
  it.effect("macOS create asks Namespace for a 4 CPU 7168 MB arm64 Mac", () =>
    Effect.gen(function* () {
      // Given
      const mac = yield* makeMac();
      // When
      const info = yield* mac.provider.create(createMac());
      // Then
      const [request] = yield* Ref.get(mac.requests);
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
      expect({ name: info.name, region: info.region }).toEqual({
        name: "abc123def4567",
        region: "us",
      });
      expect(info.os).toBe("macos");
      expect(info.size).toEqual({ cpu: 4, ramGb: 7 });
    }).pipe(withRuntime(runtimeDir())),
  );

  it.effect(
    "macOS create --size 6x14 asks Namespace for a 6 CPU 14336 MB Mac",
    () =>
      Effect.gen(function* () {
        // Given
        const mac = yield* makeMac();
        // When
        yield* mac.provider.create(createMac({ cpu: 6, ramGb: 14 }));
        // Then
        const [request] = yield* Ref.get(mac.requests);
        expect(request?.shape.virtualCpu).toBe(6);
        expect(request?.shape.memoryMegabytes).toBe(14336);
      }).pipe(withRuntime(runtimeDir())),
  );

  it.effect("macOS create asks for idle plus 60 s and arms the Max life", () =>
    Effect.gen(function* () {
      // Given
      const mac = yield* makeMac();
      yield* TestClock.setTime(0);
      // When
      const info = yield* mac.provider.create(createMac());
      // Then
      const [request] = yield* Ref.get(mac.requests);
      expect(request?.deadline).toEqual(new Date(360_000));
      expect(info.idleSeconds).toBe(300);
      const expire = (yield* Ref.get(mac.detached)).find(
        ([rel]) => rel === "namespace/expire-main",
      );
      expect(expire?.[1].slice(0, 2)).toEqual(["us", "abc123def4567"]);
    }).pipe(withRuntime(runtimeDir())),
  );

  it.effect(
    "extend on a Mac writes the Deadline file and pushes the host",
    () => {
      const runtime = runtimeDir();
      writeFileSync(join(runtime, "ns-us:abc123def4567.os"), "macos");
      writeFileSync(
        join(runtime, "ns-us:abc123def4567.sshd-known-hosts"),
        "127.0.0.1 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeSshdHostKey\n",
      );
      return Effect.gen(function* () {
        // Given
        const mac = yield* makeMac();
        yield* TestClock.setTime(0);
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
        expect(lines.some((line) => line.includes("docker exec"))).toBe(false);
      }).pipe(withRuntime(runtime));
    },
  );

  it.effect(
    "macOS create fetches ffmpeg through nsc artifact cache-url and checks every hash",
    () =>
      Effect.gen(function* () {
        // Given
        const mac = yield* makeMac();
        // When
        yield* mac.provider.create(createMac());
        // Then
        const lines = yield* Ref.get(mac.commands);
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
      }).pipe(withRuntime(runtimeDir())),
  );

  it.effect("a Tool bundle file with the wrong hash deletes the Mac", () =>
    Effect.gen(function* () {
      // Given
      const mac = yield* makeMac((line) =>
        line.startsWith("shasum -a 256")
          ? {
              stdout:
                "0000000000000000000000000000000000000000000000000000000000000000  /opt/proofbox/tools/ffmpeg\n",
            }
          : undefined,
      );
      // When
      const error = yield* Effect.flip(mac.provider.create(createMac()));
      // Then
      expect(error.message).toBe(
        "Tool bundle file /opt/proofbox/tools/ffmpeg has the wrong hash; deleted ns:us:abc123def4567. Run create again",
      );
      expect(yield* Ref.get(mac.calls)).toContain("destroy us abc123def4567");
    }).pipe(withRuntime(runtimeDir())),
  );

  it.effect("macOS create runs the prepare steps in order", () =>
    Effect.gen(function* () {
      // Given
      const mac = yield* makeMac();
      // When
      yield* mac.provider.create(createMac());
      // Then
      const lines = yield* Ref.get(mac.commands);
      const at = (text: string) =>
        lines.findIndex((line) => line.includes(text));
      expect(at("nsc artifact cache-url")).toBeGreaterThanOrEqual(0);
      expect(at("nsc artifact cache-url")).toBeLessThan(
        at("rm -f /var/run/nsc/token.json"),
      );
      expect(at("rm -f /var/run/nsc/token.json")).toBeLessThan(
        at("test ! -e /var/run/nsc/token.json"),
      );
      expect(at("test ! -e /var/run/nsc/token.json")).toBeLessThan(
        at("screencapture"),
      );
      expect(lines).toContain("dscl . -authonly runner runner");
      expect(lines).toContain(
        "sudo -n launchctl asuser 501 sudo -n -u runner security unlock-keychain -p runner /Users/runner/Library/Keychains/login.keychain-db",
      );
      expect(at("hdiutil attach")).toBeLessThan(at("dscl . -authonly"));
      expect(at("dscl . -authonly")).toBeLessThan(at("unlock-keychain"));
      expect(at("unlock-keychain")).toBeLessThan(at("screencapture"));
      // The Mac is a Sandbox only once it is prepared.
      expect(at("/tmp/proofbox-test.mov")).toBeLessThan(at("labels.json"));
      // In a folder runner cannot write, so user code cannot fake a kill.
      expect(
        at(">> /var/log/proofbox-memory-kills.log"),
      ).toBeGreaterThanOrEqual(0);
    }).pipe(withRuntime(runtimeDir())),
  );

  it.effect(
    "macOS create refuses and deletes the Mac when the token file is still there",
    () =>
      Effect.gen(function* () {
        // Given
        const mac = yield* makeMac((line) =>
          line.includes("test ! -e /var/run/nsc/token.json")
            ? { exitCode: 3 }
            : undefined,
        );
        // When
        const error = yield* Effect.flip(mac.provider.create(createMac()));
        // Then
        expect(error.message).toBe(
          "Sandbox ns:us:abc123def4567 can reach the Namespace workload token (the token file); deleted the host and refused the Sandbox",
        );
        expect(yield* Ref.get(mac.calls)).toContain("destroy us abc123def4567");
      }).pipe(withRuntime(runtimeDir())),
  );

  it.effect(
    "macOS create refuses and deletes the Mac when the Docker config is still there",
    () =>
      Effect.gen(function* () {
        // Given
        const mac = yield* makeMac((line) =>
          line.includes("test ! -e /Users/runner/.docker/config.json")
            ? { exitCode: 5 }
            : undefined,
        );
        // When
        const error = yield* Effect.flip(mac.provider.create(createMac()));
        // Then
        expect(error.message).toBe(
          "Sandbox ns:us:abc123def4567 can reach the Namespace workload token (the Docker config token); deleted the host and refused the Sandbox",
        );
        expect(yield* Ref.get(mac.calls)).toContain("destroy us abc123def4567");
      }).pipe(withRuntime(runtimeDir())),
  );

  it.effect("refuses and deletes the host when the token service answers", () =>
    Effect.gen(function* () {
      // Given
      const mac = yield* makeMac((line) =>
        line.includes("169.254.169.42") ? { exitCode: 4 } : undefined,
      );
      // When
      const error = yield* Effect.flip(mac.provider.create(createMac()));
      // Then
      expect(error.message).toBe(
        "Sandbox ns:us:abc123def4567 can reach the Namespace workload token (the token service); deleted the host and refused the Sandbox",
      );
    }).pipe(withRuntime(runtimeDir())),
  );

  it.effect("the macOS token check is one host call", () =>
    Effect.gen(function* () {
      // Given
      const mac = yield* makeMac();
      // When
      yield* mac.provider.create(createMac());
      // Then
      const lines = yield* Ref.get(mac.commands);
      expect(
        lines.filter(
          (line) =>
            line.includes("test ! -e") || line.includes("169.254.169.42"),
        ).length,
      ).toBe(1);
    }).pipe(withRuntime(runtimeDir())),
  );

  it.effect("macOS create prints checking the login password", () =>
    Effect.gen(function* () {
      // Given
      const mac = yield* makeMac();
      // When
      yield* mac.provider
        .create(createMac())
        .pipe(Effect.provide(Progress.Default));
      // Then
      const output = yield* CapturedOutput;
      const err = Chunk.toReadonlyArray(yield* Ref.get(output.err)).join("");
      expect(err).toContain("proofbox: checking the login password\n");
    }).pipe(withRuntime(runtimeDir())),
  );

  it.effect(
    "a login that rejects runner fails create and deletes the Mac",
    () =>
      Effect.gen(function* () {
        // Given
        const mac = yield* makeMac((line) =>
          line.includes("dscl . -authonly") ? { exitCode: 1 } : undefined,
        );
        // When
        const error = yield* Effect.flip(mac.provider.create(createMac()));
        // Then
        expect(error.message).toBe(
          "Sandbox ns:us:abc123def4567 failed the macOS prepare check (the login password is not runner); deleted the Mac",
        );
        expect(yield* Ref.get(mac.calls)).toContain("destroy us abc123def4567");
      }).pipe(withRuntime(runtimeDir())),
  );

  it.effect(
    "a login keychain that rejects runner fails create and deletes the Mac",
    () =>
      Effect.gen(function* () {
        // Given
        const mac = yield* makeMac((line) =>
          line.includes("unlock-keychain") ? { exitCode: 51 } : undefined,
        );
        // When
        const error = yield* Effect.flip(mac.provider.create(createMac()));
        // Then
        expect(error.message).toBe(
          "Sandbox ns:us:abc123def4567 failed the macOS prepare check (the login keychain does not unlock with runner); deleted the Mac",
        );
        expect(yield* Ref.get(mac.calls)).toContain("destroy us abc123def4567");
      }).pipe(withRuntime(runtimeDir())),
  );

  it.effect("a blocked test screenshot fails create and deletes the Mac", () =>
    Effect.gen(function* () {
      // Given
      const mac = yield* makeMac((line) =>
        line.includes("/tmp/proofbox-test.png") ? { exitCode: 1 } : undefined,
      );
      // When
      const error = yield* Effect.flip(mac.provider.create(createMac()));
      // Then
      expect(error.message).toBe(
        "Sandbox ns:us:abc123def4567 failed the macOS prepare check (the test screenshot is blocked); deleted the Mac",
      );
      expect(yield* Ref.get(mac.calls)).toContain("destroy us abc123def4567");
    }).pipe(withRuntime(runtimeDir())),
  );

  it.effect(
    "macOS create turns off display sleep before the test screenshot",
    () =>
      Effect.gen(function* () {
        // Given
        const mac = yield* makeMac();
        // When
        yield* mac.provider.create(createMac());
        // Then
        const lines = yield* Ref.get(mac.commands);
        const at = (text: string) =>
          lines.findIndex((line) => line.includes(text));
        const pmset = at("sudo -n pmset -a displaysleep 0 sleep 0 disksleep 0");
        expect(pmset).toBeGreaterThanOrEqual(0);
        expect(pmset).toBeLessThan(at("screencapture"));
      }).pipe(withRuntime(runtimeDir())),
  );

  it.effect("macOS create turns off the screen saver for runner", () =>
    Effect.gen(function* () {
      // Given
      const mac = yield* makeMac();
      // When
      yield* mac.provider.create(createMac());
      // Then
      expect(yield* Ref.get(mac.commands)).toContain(
        "sudo -n launchctl asuser 501 sudo -n -u runner defaults -currentHost write com.apple.screensaver idleTime -int 0",
      );
    }).pipe(withRuntime(runtimeDir())),
  );

  it.effect(
    "a Mac whose display can still sleep fails create and deletes the Mac",
    () =>
      Effect.gen(function* () {
        // Given
        const mac = yield* makeMac((line) =>
          line.includes("pmset -a") ? { exitCode: 1 } : undefined,
        );
        // When
        const error = yield* Effect.flip(mac.provider.create(createMac()));
        // Then
        expect(error.message).toBe(
          "Sandbox ns:us:abc123def4567 failed the macOS prepare check (the display can still sleep); deleted the Mac",
        );
        expect(yield* Ref.get(mac.calls)).toContain("destroy us abc123def4567");
      }).pipe(withRuntime(runtimeDir())),
  );

  const PngHead = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);

  it.effect(
    "a blocked test capture fails create, saves the screen, and deletes the Mac",
    () => {
      const runtime = runtimeDir();
      return Effect.gen(function* () {
        // Given
        const mac = yield* makeMac((line) =>
          line.includes("/tmp/proofbox-test.mov")
            ? { exitCode: 1 }
            : line.includes("/tmp/proofbox-fail.png")
              ? { stdout: PngHead }
              : undefined,
        );
        // When
        const error = yield* Effect.flip(mac.provider.create(createMac()));
        // Then
        const saved = join(runtime, "ns-abc123def4567-prepare.png");
        expect(error.message).toBe(
          `Sandbox ns:us:abc123def4567 failed the macOS prepare check (the test capture is blocked); saved the screen to ${saved} and deleted the Mac`,
        );
        expect(new Uint8Array(readFileSync(saved))).toEqual(PngHead);
        expect(yield* Ref.get(mac.calls)).toContain("destroy us abc123def4567");
      }).pipe(withRuntime(runtime));
    },
  );

  it.effect(
    "a blocked test capture whose screen cannot be saved names no screenshot",
    () => {
      const runtime = runtimeDir();
      return Effect.gen(function* () {
        // Given: the saving screencapture is blocked too
        const mac = yield* makeMac((line) =>
          line.includes("/tmp/proofbox-test.mov")
            ? { exitCode: 1 }
            : line.includes("/tmp/proofbox-fail.png")
              ? { exitCode: 1 }
              : undefined,
        );
        // When
        const error = yield* Effect.flip(mac.provider.create(createMac()));
        // Then
        expect(error.message).toBe(
          "Sandbox ns:us:abc123def4567 failed the macOS prepare check (the test capture is blocked); deleted the Mac",
        );
        expect(yield* Ref.get(mac.calls)).toContain("destroy us abc123def4567");
      }).pipe(withRuntime(runtime));
    },
  );

  it.effect(
    "a test capture that hangs names the alert, saves the screen, and deletes the Mac",
    () => {
      const runtime = runtimeDir();
      return Effect.gen(function* () {
        // Given: the capture is killed by its 15 s timer
        const mac = yield* makeMac((line) =>
          line.includes("/tmp/proofbox-test.mov")
            ? { exitCode: 137 }
            : line.includes("/tmp/proofbox-fail.png")
              ? { stdout: PngHead }
              : undefined,
        );
        // When
        const error = yield* Effect.flip(mac.provider.create(createMac()));
        // Then
        const saved = join(runtime, "ns-abc123def4567-prepare.png");
        expect(error.message).toBe(
          `Sandbox ns:us:abc123def4567 failed the macOS prepare check (an alert is on screen); saved the screen to ${saved} and deleted the Mac`,
        );
        expect(yield* Ref.get(mac.calls)).toContain("destroy us abc123def4567");
      }).pipe(withRuntime(runtime));
    },
  );

  it.effect(
    "a replayd alert at the test capture names the alert, saves the screen, and deletes the Mac",
    () => {
      const runtime = runtimeDir();
      return Effect.gen(function* () {
        // Given: replayd showed its alert and moved the hint date
        const mac = yield* makeMac((line) =>
          line.startsWith("plutil -extract")
            ? { stdout: "2026-10-28T17:49:21Z\n" }
            : line.includes("/tmp/proofbox-fail.png")
              ? { stdout: PngHead }
              : undefined,
        );
        // When
        const error = yield* Effect.flip(mac.provider.create(createMac()));
        // Then
        const saved = join(runtime, "ns-abc123def4567-prepare.png");
        expect(error.message).toBe(
          `Sandbox ns:us:abc123def4567 failed the macOS prepare check (an alert is on screen); saved the screen to ${saved} and deleted the Mac`,
        );
        expect(yield* Ref.get(mac.calls)).toContain("destroy us abc123def4567");
      }).pipe(withRuntime(runtime));
    },
  );

  it.effect(
    "a blocked Apple Event to System Events fails create, saves the screen, and deletes the Mac",
    () => {
      const runtime = runtimeDir();
      return Effect.gen(function* () {
        // Given: the check is killed by its 10 s timer
        const mac = yield* makeMac((line) =>
          line.includes('tell application "System Events"')
            ? { exitCode: 137 }
            : line.includes("/tmp/proofbox-fail.png")
              ? { stdout: PngHead }
              : undefined,
        );
        // When
        const error = yield* Effect.flip(mac.provider.create(createMac()));
        // Then
        const saved = join(runtime, "ns-abc123def4567-prepare.png");
        expect(error.message).toBe(
          `Sandbox ns:us:abc123def4567 failed the macOS prepare check (Apple Events to System Events are blocked); saved the screen to ${saved} and deleted the Mac`,
        );
        expect(yield* Ref.get(mac.calls)).toContain("destroy us abc123def4567");
        const lines = yield* Ref.get(mac.commands);
        expect(lines.some((line) => line.includes("labels.json"))).toBe(false);
      }).pipe(withRuntime(runtime));
    },
  );

  it.effect(
    "macOS create checks Apple Events to System Events after the grant and the test capture",
    () =>
      Effect.gen(function* () {
        // Given
        const mac = yield* makeMac();
        // When
        yield* mac.provider.create(createMac());
        // Then
        const lines = yield* Ref.get(mac.commands);
        const at = (text: string) =>
          lines.findIndex((line) => line.includes(text));
        expect(at("kTCCServiceAppleEvents")).toBeGreaterThanOrEqual(0);
        expect(at("kTCCServiceAppleEvents")).toBeLessThan(
          at("/tmp/proofbox-test.mov"),
        );
        expect(at("/tmp/proofbox-test.mov")).toBeLessThan(
          at('tell application "System Events"'),
        );
        expect(at('tell application "System Events"')).toBeLessThan(
          at("labels.json"),
        );
      }).pipe(withRuntime(runtimeDir())),
  );

  it.effect("macOS create prints only the eight prepare steps", () =>
    Effect.gen(function* () {
      // Given
      const mac = yield* makeMac();
      // When
      yield* mac.provider
        .create(createMac())
        .pipe(Effect.provide(Progress.Default));
      // Then
      const output = yield* CapturedOutput;
      const err = Chunk.toReadonlyArray(yield* Ref.get(output.err)).join("");
      expect(err).toBe(
        "proofbox: starting sshd\nproofbox: installing the Tool bundle\nproofbox: checking the Namespace token is out of reach\nproofbox: setting up screen access\nproofbox: making the Secrets RAM disk\nproofbox: checking the login password\nproofbox: keeping the screen awake\nproofbox: taking a test screenshot and capture\n",
      );
    }).pipe(withRuntime(runtimeDir())),
  );

  it.effect(
    "macOS create refuses and deletes the Mac when the RAM disk cannot be made",
    () =>
      Effect.gen(function* () {
        // Given
        const mac = yield* makeMac((line) =>
          line.includes("hdiutil attach -nomount ram://16384")
            ? { exitCode: 1 }
            : undefined,
        );
        // When
        const error = yield* Effect.flip(mac.provider.create(createMac()));
        // Then
        expect(error.message).toBe(
          "Sandbox ns:us:abc123def4567 failed the macOS prepare check (the Secrets RAM disk cannot be made); deleted the Mac",
        );
        expect(yield* Ref.get(mac.calls)).toContain("destroy us abc123def4567");
        const lines = yield* Ref.get(mac.commands);
        expect(lines.some((line) => line.includes("labels.json"))).toBe(false);
      }).pipe(withRuntime(runtimeDir())),
  );

  it.effect(
    "macOS create makes the Secrets RAM disk after the token is gone and before the test capture",
    () =>
      Effect.gen(function* () {
        // Given
        const mac = yield* makeMac();
        // When
        yield* mac.provider.create(createMac());
        // Then
        const lines = yield* Ref.get(mac.commands);
        const at = (text: string) =>
          lines.findIndex((line) => line.includes(text));
        expect(at("hdiutil attach -nomount ram://16384")).toBeGreaterThan(
          at("test ! -e /var/run/nsc/token.json"),
        );
        expect(at("hdiutil attach -nomount ram://16384")).toBeLessThan(
          at("/tmp/proofbox-test.mov"),
        );
      }).pipe(withRuntime(runtimeDir())),
  );

  it.effect("macOS create restarts replayd after it writes the approval", () =>
    Effect.gen(function* () {
      // Given
      const mac = yield* makeMac();
      // When
      yield* mac.provider.create(createMac());
      // Then
      const lines = yield* Ref.get(mac.commands);
      const approval = lines.findIndex((line) =>
        line.includes("kScreenCaptureApprovalLastAlerted"),
      );
      const restart = lines.findIndex((line) =>
        line.includes("killall -9 replayd"),
      );
      const capture = lines.findIndex((line) =>
        line.includes("/tmp/proofbox-test.png"),
      );
      expect(approval).toBeGreaterThanOrEqual(0);
      expect(restart).toBeGreaterThanOrEqual(approval);
      expect(restart).toBeLessThan(capture);
    }).pipe(withRuntime(runtimeDir())),
  );

  it.effect(
    "macOS create grants sshd Apple Events to System Events, Terminal, and Finder",
    () =>
      Effect.gen(function* () {
        // Given
        const mac = yield* makeMac();
        // When
        yield* mac.provider.create(createMac());
        // Then
        const lines = yield* Ref.get(mac.commands);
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
      }).pipe(withRuntime(runtimeDir())),
  );

  it.effect(
    "macOS create grants screen and input access to the three sshd programs",
    () =>
      Effect.gen(function* () {
        // Given
        const mac = yield* makeMac();
        // When
        yield* mac.provider.create(createMac());
        // Then
        const lines = yield* Ref.get(mac.commands);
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
      }).pipe(withRuntime(runtimeDir())),
  );

  it.effect("macOS create pre-answers replayd for sshd-keygen-wrapper", () =>
    Effect.gen(function* () {
      // Given
      const mac = yield* makeMac();
      // When
      yield* mac.provider.create(createMac());
      // Then
      const lines = yield* Ref.get(mac.commands);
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
    }).pipe(withRuntime(runtimeDir())),
  );

  it.effect(
    "a failed Apple Events grant fails create at setting up screen access",
    () =>
      Effect.gen(function* () {
        // Given
        const mac = yield* makeMac((line) =>
          line.includes("kTCCServiceAppleEvents")
            ? { exitCode: 1, stderr: "Error: unable to open database file\n" }
            : undefined,
        );
        // When
        const error = yield* Effect.flip(
          mac.provider
            .create(createMac())
            .pipe(Effect.provide(Progress.Default)),
        );
        // Then
        expect(error.message).toBe(
          "Provider namespace failed: granting Apple Events failed on the Mac: Error: unable to open database file",
        );
        const output = yield* CapturedOutput;
        const err = Chunk.toReadonlyArray(yield* Ref.get(output.err)).join("");
        expect(err).toBe(
          "proofbox: starting sshd\nproofbox: installing the Tool bundle\nproofbox: checking the Namespace token is out of reach\nproofbox: setting up screen access\n",
        );
        expect(yield* Ref.get(mac.calls)).toContain("destroy us abc123def4567");
      }).pipe(withRuntime(runtimeDir())),
  );

  it.effect(
    "a Mac whose prepare outlasts the idle time gets its Deadline from the end of prepare",
    () =>
      Effect.gen(function* () {
        // Given: the Tool bundle check takes 10 minutes, past idle plus 60 s
        const mac = yield* makeMac(undefined, (line) =>
          line.startsWith("shasum -a 256")
            ? TestClock.adjust(Duration.minutes(10))
            : Effect.void,
        );
        yield* TestClock.setTime(0);
        // When
        const info = yield* mac.provider.create(createMac());
        // Then
        expect(info.createdAt.toISOString()).toBe("1970-01-01T00:00:00.000Z");
        expect(info.deadline.toISOString()).toBe("1970-01-01T00:16:00.000Z");
        const lines = yield* Ref.get(mac.commands);
        expect(lines.find((line) => line.includes("/deadline"))).toContain(
          "960",
        );
      }).pipe(withRuntime(runtimeDir())),
  );

  it.effect("the host kill count skips idle-daemon kills", () =>
    Effect.sync(() => {
      // Given
      const log = join(runtimeDir(), "memory-kills.log");
      writeFileSync(log, `${JETSAM_LINES}\n`);
      // When
      const count = execFileSync("sh", ["-c", macKillCount(log)], {
        encoding: "utf8",
      });
      // Then
      expect(count).toBe("2\n");
    }),
  );

  it.scoped("a warm exec on a Mac makes one call over the link", () => {
    const runtime = runtimeDir();
    writeFileSync(join(runtime, "ns-us:abc123def4567.os"), "macos");
    writeFileSync(
      join(runtime, "ns-us:abc123def4567.sshd-known-hosts"),
      "127.0.0.1 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeSshdHostKey\n",
    );
    const text = (bytes: string): ExecEvent => ({
      _tag: "Stderr",
      bytes: new TextEncoder().encode(bytes),
    });
    return Effect.gen(function* () {
      // Given
      const mac = yield* makeMac((line) =>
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
          : line.includes("proofbox-start")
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
            : undefined,
      );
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
            : { _tag: event._tag, text: new TextDecoder().decode(event.bytes) },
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
  });

  it.effect(
    "a Mac Live view sets the VNC password and forwards port 5900",
    () => {
      const runtime = runtimeDir();
      return Effect.gen(function* () {
        // Given: the VNC password script prints the settled password
        const mac = yield* makeMac(
          (line) =>
            line.includes("-setvnclegacy")
              ? { stdout: "Xy7kQ2mA\n" }
              : undefined,
          undefined,
          () => Effect.succeed({ port: 50123, gone: Effect.never }),
        );
        yield* mac.provider.create(createMac());
        // When
        const liveView = mac.provider.liveView;
        const view = yield* liveView === undefined
          ? Effect.die("no liveView")
          : liveView({ name: "abc123def4567", region: "us" });
        // Then
        expect(view.address).toBe("127.0.0.1:50123");
        expect(view.password).toBe("Xy7kQ2mA");
        expect(yield* Ref.get(mac.calls)).toContain(
          "portForward us:abc123def4567 5900",
        );
      }).pipe(Effect.scoped, withRuntime(runtime));
    },
  );

  it.effect("closing the last Mac Live view turns VNC off", () => {
    const runtime = runtimeDir();
    return Effect.gen(function* () {
      // Given: the VNC password script prints the settled password
      const mac = yield* makeMac(
        (line) =>
          line.includes("-setvnclegacy") ? { stdout: "Xy7kQ2mA\n" } : undefined,
        undefined,
        () => Effect.succeed({ port: 50123, gone: Effect.never }),
      );
      yield* mac.provider.create(createMac());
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
    }).pipe(withRuntime(runtime));
  });

  it("exec on a Mac from another machine exits 125 without opening the gateway", async () => {
    // Given: the API labels the Mac, but this machine has no local files.
    const ns = await startFakeNamespace((call) =>
      call.method === "ListInstances"
        ? {
            json: {
              instances: [
                {
                  instanceId: "abc123def4567",
                  labels: [{ name: "proofbox.os", value: "macos" }],
                },
              ],
            },
          }
        : { json: {} },
    );
    const env = makeEnv();
    try {
      // When
      const result = await runCli(
        env,
        ["exec", "ns:us:abc123def4567", "--", "true"],
        {
          set: {
            PROOFBOX_NAMESPACE_TOKEN: TENANT_1,
            PROOFBOX_NAMESPACE_COMPUTE_URL: ns.url,
          },
        },
      );
      // Then
      expect(result).toEqual({
        stdout: "",
        stderr:
          "Sandbox ns:us:abc123def4567 was made by an older proofbox, or on another machine, so this machine cannot reach its sshd. Delete it and create a new one. Run: proofbox delete ns:us:abc123def4567\n",
        exitCode: 125,
      });
      expect(ns.calls.some((call) => call.method === "ListInstances")).toBe(
        true,
      );
      expect(ns.calls.some((call) => call.method === "GetSSHConfig")).toBe(
        false,
      );
    } finally {
      cleanupEnvs();
      await ns.close();
    }
  });

  it.effect("a local Mac OS file needs no API lookup", () => {
    const runtime = runtimeDir();
    return Effect.gen(function* () {
      // Given: this machine knows it is a Mac but has no sshd pin.
      const mac = yield* makeMac();
      writeFileSync(join(runtime, "ns-us:abc123def4567.os"), "macos\n");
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
    }).pipe(withRuntime(runtime));
  });

  it.effect("list names a Mac host with no Sandbox state as unfinished", () =>
    Effect.gen(function* () {
      // Given: a Mac host whose state file was never written
      const paths = yield* keeperPaths({
        provider: "ns",
        name: "us:mac000000000a",
      }).pipe(Effect.provide(NodeContext.layer));
      writeFileSync(
        paths.sshdKnownHosts,
        "127.0.0.1 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeSshdHostKey\n",
      );
      const mac = yield* makeMac(
        () => ({
          exitCode: 1,
          stderr: "cat: /var/proofbox/labels.json: No such file or directory",
        }),
        undefined,
        undefined,
        undefined,
        [UNFINISHED_MAC],
      );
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
    }).pipe(withRuntime(runtimeDir())),
  );

  it.effect("list names a Mac with no pinned sshd host key as unreached", () =>
    Effect.gen(function* () {
      // Given
      const mac = yield* makeMac(undefined, undefined, undefined, undefined, [
        UNFINISHED_MAC,
      ]);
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
    }).pipe(withRuntime(runtimeDir())),
  );

  it.effect(
    "list names a host Namespace is still starting without reading it",
    () =>
      Effect.gen(function* () {
        // Given: Namespace still makes the Mac host; the link notes each read
        const mac = yield* makeMac(undefined, undefined, undefined, undefined, [
          { ...UNFINISHED_MAC, starting: true },
        ]);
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
      }).pipe(withRuntime(runtimeDir())),
  );
});
