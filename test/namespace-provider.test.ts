import { join } from "node:path";
import { NodeContext } from "@effect/platform-node";
import { it } from "@effect/vitest";
import {
  Cause,
  Chunk,
  ConfigProvider,
  Deferred,
  Duration,
  Effect,
  Exit,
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
import { CliOutput } from "../src/cli-output.ts";
import {
  CHECKS_START,
  checksTrailer,
  pushFailedTrailer,
} from "../src/command-checks.ts";
import { execInSandbox } from "../src/commands/exec.ts";
import { makeDockerClient } from "../src/docker/docker-client.ts";
import {
  LinkDroppedError,
  NotLoggedInError,
  ProviderLimitError,
  ProviderUnavailableError,
  SandboxGoneError,
  TokenPermissionError,
} from "../src/errors.ts";
import { hostFiles } from "../src/host-files.ts";
import { linkDockerHost } from "../src/namespace/link-docker.ts";
import { type LinuxHost, makeLinuxHost } from "../src/namespace/linux-host.ts";
import type {
  InstanceListed,
  NamespaceApi,
} from "../src/namespace/namespace-api.ts";
import { makeNamespaceProvider } from "../src/namespace/namespace-provider.ts";
import type {
  Link,
  LinkRoute,
  OpenLink,
  SshForward,
} from "../src/namespace/ssh-link.ts";
import { Progress } from "../src/progress.ts";
import type {
  ExecEvent,
  ExecStream,
  Os,
  Provider,
  SandboxRef,
} from "../src/provider.ts";
import { TOOL_BUNDLE } from "../src/tool-bundle.ts";
import { cleanupEnvs, scopedTempDir } from "./support/cli.ts";
import { nodeExecutor } from "./support/executor.ts";
import { runOnFakeNamespace } from "./support/fake-namespace-api.ts";
import { startKeeper } from "./support/keeper.ts";
import {
  callLines,
  fakeNamespaceApi,
  hostAnswers,
  listInstances,
  type NamespaceCall,
} from "./support/namespace-api.ts";
import { unusedHost } from "./support/namespace-hosts.ts";
import { nodeFs } from "./support/node-fs.ts";
import { CapturedOutput, testOutput } from "./support/output.ts";

// The real Progress, writing to output the test reads back.
const capturedProgress = Progress.Default.pipe(Layer.provideMerge(testOutput));

// Everything the test's Progress and output wrote to stderr so far.
const stderrText = Effect.gen(function* () {
  const output = yield* CapturedOutput;
  return Chunk.join(yield* Ref.get(output.err), "");
});

const withRuntime = (runtime: string) =>
  Effect.withConfigProvider(
    ConfigProvider.fromMap(new Map([["PROOFBOX_RUNTIME_DIR", runtime]])),
  );

// Runs the test in a fresh runtime folder, with the OS file of
// us:abc123def4567 when os is given; each `pinned` Sandbox
// (`<region>:<name>`) gets the sshd host key pin create would have written.
const runtimeFor =
  (os: Os | undefined, pinned: ReadonlyArray<string>) =>
  <A, E, R>(test: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const runtime = yield* scopedTempDir("proofbox-runtime-");
      if (os !== undefined) {
        yield* nodeFs.writeFileString(
          join(runtime, "ns-us:abc123def4567.os"),
          `${os}\n`,
        );
      }
      for (const stem of pinned) {
        yield* nodeFs.writeFileString(
          join(runtime, `ns-${stem}.sshd-known-hosts`),
          "127.0.0.1 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeSshdHostKey\n",
        );
      }
      return yield* test.pipe(withRuntime(runtime));
    }).pipe(Effect.scoped);

// A fresh runtime folder; each `pinned` Sandbox (`<region>:<name>`) gets
// the sshd host key pin create would have written.
const runtimeConfig = (...pinned: ReadonlyArray<string>) =>
  runtimeFor(undefined, pinned);

// A fresh runtime folder whose OS file for us:abc123def4567 says os, as
// create leaves it; each pinned Sandbox gets its sshd host key pin.
const osRuntimeConfig = (os: Os, ...pinned: ReadonlyArray<string>) =>
  runtimeFor(os, pinned);

// The local files of Sandbox us:abc123def4567, under the runtime folder the
// test's config names.
const sandboxPaths = hostFiles({
  prefix: "ns",
  region: "us",
  name: "abc123def4567",
}).pipe(Effect.provide(NodeContext.layer));

interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const done = (stdout = ""): RunResult => ({ exitCode: 0, stdout, stderr: "" });

const exited = (exitCode: number, stderr = ""): RunResult => ({
  exitCode,
  stdout: "",
  stderr,
});

const BASE_EXPIRY = [
  "ensureImageExpiry proofbox-base-linux sha256:ba5e 336",
  "ensureImageExpiry proofbox-base-linux sha256:cd34 336",
  "ensureImageExpiry proofbox-base-linux sha256:ef56 336",
];

// The host key the sshd step prints, as a Linux host's sshd would.
const SSHD_HOST_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeSshdHostKey\n";

const tenantRun = (commandLine: string) => {
  if (commandLine.includes("cat /etc/ssh/ssh_host_ed25519_key.pub")) {
    return Effect.succeed(done(SSHD_HOST_KEY));
  }
  return Effect.succeed(
    done(commandLine.includes("metadata.json") ? "tenant_x\n" : ""),
  );
};

// A link that answers the `docker inspect` `list` runs on each host:
// the container's labels name it by its six-letter host id, and the
// Deadline file reads as far future.
const listRun = (commandLine: string) => {
  if (commandLine.includes("/run/proofbox/deadline")) {
    return Effect.succeed(done("9999999999\n"));
  }
  if (commandLine.includes("'docker' 'inspect'")) {
    const short = /proofbox-([a-z0-9]+)/.exec(commandLine)?.[1] ?? "";
    return Effect.succeed(
      done(
        `${JSON.stringify({
          "proofbox.name": short,
          "proofbox.os": "linux",
          "proofbox.created-at": "2026-01-01T00:00:00Z",
          "proofbox.idle-seconds": "300",
          "proofbox.max-life-at": "2099-01-01T00:00:00Z",
        })}|true\n`,
      ),
    );
  }
  return tenantRun(commandLine);
};

type DockerSubcommand =
  | "version"
  | "image"
  | "buildx"
  | "pull"
  | "push"
  | "commit"
  | "run"
  | "exec"
  | "inspect"
  | "rm";

// What the host's docker answers to one subcommand, given the whole command
// line and `usual`, the answer a working host gives it.
type DockerAnswer = (
  commandLine: string,
  usual: Effect.Effect<RunResult>,
) => ReturnType<Link["run"]>;

type DockerAnswers = Partial<Record<DockerSubcommand, DockerAnswer>>;

// The labels of a `docker run` command line.
const runLabels = (commandLine: string): Record<string, string> =>
  Object.fromEntries(
    [...commandLine.matchAll(/'--label' '([^'=]*)=([^']*)'/g)].map(
      ([, key = "", value = ""]) => [key, value],
    ),
  );

// A link's `run` for a Linux host: each `'docker' ...` line the real Docker
// client sends answers from `answers`, by subcommand, or as a working host
// would: the registry has the Snapshot and the Base, `inspect` gives the
// labels of the last `run`, and the Deadline reads as far future. Every
// other line goes to `host`. `ran` keeps each line in order.
const dockerRun = Effect.fn("namespaceProviderTest.dockerRun")(function* (
  answers: DockerAnswers = {},
  host: Link["run"] = tenantRun,
) {
  const ran = yield* Ref.make<ReadonlyArray<string>>([]);
  const labels = yield* Ref.make<Record<string, string>>({});
  const usual: Record<
    DockerSubcommand,
    (commandLine: string) => Effect.Effect<RunResult>
  > = {
    version: () => Effect.succeed(done("amd64\n")),
    image: () =>
      Effect.succeed(
        done("nscr.io/tenant_x/proofbox-snapshot-linux@sha256:ab12\n"),
      ),
    buildx: () =>
      Effect.succeed(
        done(
          `${JSON.stringify({
            digest: "sha256:ba5e",
            manifests: [{ digest: "sha256:cd34" }, { digest: "sha256:ef56" }],
          })}\n`,
        ),
      ),
    pull: () => Effect.succeed(done()),
    push: () => Effect.succeed(done()),
    commit: () => Effect.succeed(done()),
    run: (commandLine) =>
      Ref.set(labels, runLabels(commandLine)).pipe(Effect.as(done())),
    exec: (commandLine) => {
      const file = /'sha256sum' '([^']*)'/.exec(commandLine)?.[1];
      if (file !== undefined) {
        const tool = TOOL_BUNDLE.find((each) => each.path === file);
        return Effect.succeed(
          done(`${tool?.linux?.amd64.sha256 ?? ""}  ${file}\n`),
        );
      }
      return Effect.succeed(
        done(
          commandLine.includes("'cat' '/run/proofbox/deadline'")
            ? "9999999999\n"
            : "",
        ),
      );
    },
    inspect: () =>
      Effect.map(Ref.get(labels), (all) =>
        done(`${JSON.stringify(all)}|true\n`),
      ),
    rm: () => Effect.succeed(done()),
  };
  const isSubcommand = (name: string): name is DockerSubcommand =>
    Object.hasOwn(usual, name);
  const run: Link["run"] = (commandLine) =>
    Ref.update(ran, (all) => [...all, commandLine]).pipe(
      Effect.zipRight(
        Effect.suspend(() => {
          const subcommand = /^'docker' '([^']*)'/.exec(commandLine)?.[1];
          if (subcommand === undefined) {
            return host(commandLine);
          }
          if (!isSubcommand(subcommand)) {
            return Effect.dieMessage(`no docker answer for ${commandLine}`);
          }
          const normal = usual[subcommand](commandLine);
          return answers[subcommand]?.(commandLine, normal) ?? normal;
        }),
      ),
    );
  return { run, ran };
});

// The last argument of each `docker <subcommand>` line: the image of a run,
// the tag of a pull or a push.
const lastArgs = (lines: ReadonlyArray<string>, subcommand: DockerSubcommand) =>
  lines
    .filter((line) => line.startsWith(`'docker' '${subcommand}' `))
    .map((line) => /'([^']*)'$/.exec(line)?.[1] ?? "");

// A Linux Live view's link: `run` as given, and every stream, such as the
// x11vnc start, sends `events`.
const liveLink =
  (run: Link["run"], events: ExecStream): OpenLink =>
  () =>
    Effect.succeed<Link>({ stream: () => events, run });

// x11vnc's start, which prints the settled password.
const X11VNC_STARTS = Stream.fromIterable<ExecEvent>([
  { _tag: "Stdout", bytes: new TextEncoder().encode("Pw4xQ9zT") },
  { _tag: "Exit", code: 0 },
]);

// Links that keep where each one went, `<owner> <to>[ <user>]`, and which
// route each command line took; `sshdDown` fails the sshd open as a dead
// sshd would.
const routedLinks = Effect.fn("namespaceProviderTest.routedLinks")(function* (
  run: Link["run"],
  sshdDown = false,
) {
  const links = yield* Ref.make<ReadonlyArray<string>>([]);
  const routed = yield* Ref.make<
    ReadonlyArray<readonly [LinkRoute["to"], string]>
  >([]);
  const openLink: OpenLink = (_ref, _paths, owner, route) =>
    Ref.update(links, (all) => [
      ...all,
      `${owner.by} ${route.to}${route.to === "sshd" ? ` ${route.user}` : ""}`,
    ]).pipe(
      Effect.zipRight(
        route.to === "sshd" && sshdDown
          ? Effect.fail(
              new ProviderUnavailableError({
                provider: "namespace",
                reason:
                  "Could not connect to Sandbox ns:us:abc123def4567 over SSH (ssh exited). Try again in a minute.",
              }),
            )
          : Effect.succeed<Link>({
              stream: () => Stream.empty,
              run: (line) =>
                Ref.update(routed, (all) => [
                  ...all,
                  [route.to, line] as const,
                ]).pipe(Effect.zipRight(run(line))),
            }),
      ),
    );
  return { openLink, links, routed };
});

const BASE_IMAGE = /^nscr\.io\/tenant_x\/proofbox-base-linux:[0-9a-f]{12}$/;

interface ProviderOptions {
  // With no `run`, the link answers as `dockerRun()` does.
  readonly run?: Link["run"];
  readonly instances?: ReadonlyArray<InstanceListed>;
  readonly answers?: Partial<NamespaceApi>;
  readonly region?: string;
  readonly forward?: SshForward;
  readonly openLink?: OpenLink;
  readonly macos?: LinuxHost;
}

// A Namespace Provider on the shared Compute API fake, where each host call
// works unless `answers` says otherwise, and the real Docker client over
// the link; gives it and the fake's calls.
const makeProvider = Effect.fn("namespaceProviderTest.makeProvider")(function* (
  options: ProviderOptions = {},
) {
  const { api, calls } = yield* fakeNamespaceApi({
    instances: options.instances ?? [],
    answers: { ...hostAnswers, ...options.answers },
  });
  const run = options.run ?? (yield* dockerRun()).run;
  const openLink =
    options.openLink ??
    (() =>
      Effect.succeed<Link>({
        stream: () => Stream.empty,
        run,
      }));
  const provider = makeNamespaceProvider({
    executor: nodeExecutor,
    fs: nodeFs,
    api,
    login: Effect.succeed({
      token: Redacted.make("token"),
      region: Option.fromNullable(options.region),
    }),
    openLink,
    forward: options.forward ?? (() => Effect.die("unused")),
    spawnDetached: () => Effect.void,
    hosts: {
      linux: makeLinuxHost({
        api,
        fs: nodeFs,
        dockerFor: (link) =>
          makeDockerClient(nodeExecutor, linkDockerHost(link)),
      }),
      macos: options.macos ?? unusedHost("macos"),
    },
  });
  return { provider, calls };
});

// The create options most tests use: a Linux Sandbox, idle 15 minutes, Max
// life 3 hours; extra changes any of them.
const createOptions = (
  extra: Partial<Parameters<Provider["create"]>[0]> = {},
) => ({
  os: "linux" as const,
  idle: Duration.minutes(15),
  maxLife: Duration.hours(3),
  ...extra,
});

// Runs the test in a fresh runtime folder, with the prep limit and the
// create limit set when given.
const prepConfig =
  (prepTimeout?: string, createTimeout?: string) =>
  <A, E, R>(test: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const runtime = yield* scopedTempDir("proofbox-runtime-");
      return yield* test.pipe(
        Effect.withConfigProvider(
          ConfigProvider.fromMap(
            new Map([
              ["PROOFBOX_RUNTIME_DIR", runtime],
              ...(prepTimeout === undefined
                ? []
                : [["PROOFBOX_NS_PREPARE_TIMEOUT", prepTimeout] as const]),
              ...(createTimeout === undefined
                ? []
                : [["PROOFBOX_NS_CREATE_TIMEOUT", createTimeout] as const]),
            ]),
          ),
        ),
      );
    }).pipe(Effect.scoped);

// A docker pull that never ends, as a stalled registry pull would. It
// fires `stuck` once the pull starts.
const stalledPull = (stuck: Deferred.Deferred<void>): DockerAnswers => ({
  pull: () =>
    Deferred.succeed(stuck, undefined).pipe(Effect.zipRight(Effect.never)),
});

// A Namespace wait that fires `started`, then takes `span`.
const slowWait =
  (started: Deferred.Deferred<void>, span: Duration.Duration) => () =>
    Deferred.succeed(started, undefined).pipe(
      Effect.zipRight(Effect.sleep(span)),
    );

// Runs one create on a Provider made from options; gives the message it
// failed with and the API calls, as lines.
const refusedCreate = Effect.fn("namespaceProviderTest.refusedCreate")(
  function* (options: ProviderOptions) {
    const { provider, calls } = yield* makeProvider(options);
    const error = yield* Effect.flip(provider.create(createOptions()));
    return { message: error.message, calls: yield* callLines(calls) };
  },
);

// Forks a create on a Provider made from options, waits until it is stuck,
// then moves the clock `by`; gives the create's fiber and the API calls.
// The clock moves only once stuck fires: the steps before it read real
// files and run ssh-keygen, which a clock move does not wait for.
const timedCreate = Effect.fn("namespaceProviderTest.timedCreate")(function* (
  options: ProviderOptions,
  create: Parameters<Provider["create"]>[0],
  clock: {
    readonly stuck: Deferred.Deferred<void>;
    readonly by: Duration.Duration;
  },
) {
  const { provider, calls } = yield* makeProvider(options);
  const fiber = yield* Effect.fork(provider.create(create));
  yield* Deferred.await(clock.stuck);
  yield* TestClock.adjust(clock.by);
  return { fiber, calls };
});

// A Mac host whose prepare fires stuck at step, then never ends; with
// cleanupHangs its cleanup on an interrupt never ends either, as a docker rm
// -f on a stuck Docker would.
const stuckMacHost = (
  stuck: Deferred.Deferred<void>,
  step: string,
  cleanupHangs = false,
): LinuxHost => ({
  ...unusedHost("macos"),
  sshd: { start: "cat /etc/ssh/ssh_host_ed25519_key.pub", user: "runner" },
  prepare: () =>
    Effect.flatMap(Progress, (progress) =>
      progress.step(
        step,
        Deferred.succeed(stuck, undefined).pipe(
          Effect.zipRight(Effect.never),
          Effect.onInterrupt(() => (cleanupHangs ? Effect.never : Effect.void)),
        ),
      ),
    ),
});

// Saves Sandbox us:abc123def4567 as Snapshot 22d0cf15eb8e.
const saveSnapshot = Effect.fn("namespaceProviderTest.saveSnapshot")(
  (provider: Provider) =>
    Effect.fromNullable(provider.snapshots).pipe(
      Effect.orDie,
      Effect.flatMap((snapshots) =>
        snapshots.save({ name: "abc123def4567", region: "us" }, "22d0cf15eb8e"),
      ),
    ),
);

// Lists Sandboxes on a Provider made from options; gives the list and the API
// calls, as lines.
const listOn = Effect.fn("namespaceProviderTest.listOn")(function* (
  options: ProviderOptions,
) {
  const { provider, calls } = yield* makeProvider(options);
  const listed = yield* provider.list;
  return { listed, calls: yield* callLines(calls) };
});

// The message of the error a create ended with, if it failed.
const failureMessage = <A, E extends { readonly message: string }>(
  exit: Exit.Exit<A, E>,
) =>
  Exit.isFailure(exit)
    ? Option.getOrUndefined(
        Option.map(Cause.failureOption(exit.cause), (error) => error.message),
      )
    : undefined;

const destroys = (lines: ReadonlyArray<string>) =>
  lines.filter((line) => line === "destroy us abc123def4567");

// A line ends with the seconds the extend asked for.
const extendCalls = (lines: ReadonlyArray<string>) =>
  lines.filter((line) => line.startsWith("extend us abc123def4567 ")).length;

// The image expiry calls so far, as lines.
const expiries = Effect.fn("namespaceProviderTest.expiries")(
  (calls: Ref.Ref<ReadonlyArray<NamespaceCall>>) =>
    Effect.map(callLines(calls), (lines) =>
      lines.filter((line) => line.startsWith("ensureImageExpiry")),
    ),
);

describe("Namespace Provider", () => {
  afterEach(cleanupEnvs);

  it("exec with no local OS file fails before opening a link when lookup fails", async () => {
    // When: this machine has no local files and Namespace cannot list hosts.
    const run = await runOnFakeNamespace(
      (call) =>
        call.method === "ListInstances"
          ? { error: { code: "unavailable", message: "lookup unavailable" } }
          : { json: {} },
      ["exec", "ns:us:abc123def4567", "--", "true"],
    );
    // Then
    expect(run.result).toEqual({
      stdout: "",
      stderr: "Could not reach Namespace. Check your network and try again.\n",
      exitCode: 125,
    });
    expect(run.calls.map((call) => call.method)).toEqual(["ListInstances"]);
    expect(run.runtimeFiles).toEqual([]);
  });

  it("list fails as unreachable when ListInstances never answers", async () => {
    // When: ListInstances never answers; the request limit is 1s
    const run = await runOnFakeNamespace(
      (call) => (call.method === "ListInstances" ? "hang" : { json: {} }),
      ["list"],
      { PROOFBOX_NS_REQUEST_TIMEOUT: "1s" },
    );
    // Then
    expect(run.result).toEqual({
      stdout: "",
      stderr:
        "Could not list Sandboxes in namespace: Could not reach Namespace. Check your network and try again.\nNo live Sandboxes\n",
      exitCode: 0,
    });
  });

  it.effect("a host with no local OS file and no OS label stays Linux", () =>
    Effect.gen(function* () {
      // Given: another host is a Mac; the requested host has no OS label.
      const { provider, calls } = yield* makeProvider({
        run: listRun,
        instances: [
          { id: "other00000001", labels: { "proofbox.os": "macos" } },
          { id: "abc123def4567", labels: {} },
        ],
      });
      // When
      const info = yield* provider.get({ name: "abc123def4567", region: "us" });
      // Then
      expect(info.os).toBe("linux");
      expect(yield* callLines(calls)).toContain("list us");
    }).pipe(runtimeConfig("us:abc123def4567")),
  );

  it.effect("a local Linux OS file needs no API lookup", () =>
    Effect.gen(function* () {
      // Given: the local OS file takes precedence over the API label.
      const { provider, calls } = yield* makeProvider({
        run: listRun,
        instances: [
          { id: "abc123def4567", labels: { "proofbox.os": "macos" } },
        ],
      });
      // When
      const info = yield* provider.get({ name: "abc123def4567", region: "us" });
      // Then
      expect(info.os).toBe("linux");
      expect(yield* callLines(calls)).toEqual([]);
    }).pipe(osRuntimeConfig("linux", "us:abc123def4567")),
  );

  it.effect(
    "an unreadable local OS file fails with a Provider error that names the file",
    () =>
      Effect.gen(function* () {
        // Given: an OS file that is a folder, so reading it fails
        const ran = yield* Ref.make<ReadonlyArray<string>>([]);
        const recordingRun: Link["run"] = (commandLine) =>
          Ref.update(ran, (all) => [...all, commandLine]).pipe(
            Effect.zipRight(listRun(commandLine)),
          );
        const { provider, calls } = yield* makeProvider({
          run: recordingRun,
          instances: [
            { id: "abc123def4567", labels: { "proofbox.os": "macos" } },
          ],
        });
        const paths = yield* sandboxPaths;
        yield* nodeFs.makeDirectory(paths.os);
        // When
        const error = yield* Effect.flip(
          provider.get({ name: "abc123def4567", region: "us" }),
        );
        // Then
        expect({
          message: error.message,
          calls: yield* callLines(calls),
          ran: yield* Ref.get(ran),
        }).toEqual({
          message: `Provider namespace failed: could not read the OS file ${paths.os}: EISDIR: illegal operation on a directory, read`,
          calls: [],
          ran: [],
        });
      }).pipe(runtimeConfig("us:abc123def4567")),
  );

  for (const [left, deadline, written, pushed] of [
    ["15 min", "1970-01-01T00:25:00Z", "900", "900"],
    ["1 min", "1970-01-01T00:11:00Z", "60", "120"],
  ] as const) {
    it.effect(
      `extend writes the Deadline and starts one nsc extend for the seconds left, at least 120 s (${left} left)`,
      () =>
        Effect.gen(function* () {
          // Given
          const commands = yield* Ref.make<ReadonlyArray<string>>([]);
          const link: Link = {
            stream: () => Stream.empty,
            run: (commandLine) =>
              Ref.update(commands, (all) => [...all, commandLine]).pipe(
                Effect.as({ exitCode: 0, stdout: "", stderr: "" }),
              ),
          };
          const spawned = yield* Ref.make<
            ReadonlyArray<readonly [string, string, ReadonlyArray<string>]>
          >([]);
          const { api } = yield* fakeNamespaceApi({ answers: hostAnswers });
          const dockerFor = (sandbox: Link) =>
            makeDockerClient(nodeExecutor, linkDockerHost(sandbox));
          const openLink = () => Effect.succeed(link);
          const provider = makeNamespaceProvider({
            executor: nodeExecutor,
            fs: nodeFs,
            api,
            login: Effect.die("unused"),
            openLink,
            forward: () => Effect.die("unused"),
            spawnDetached: (provider, rel, args) =>
              Ref.update(spawned, (all) => [
                ...all,
                [provider, rel, args] as const,
              ]),
            hosts: {
              linux: makeLinuxHost({ api, fs: nodeFs, dockerFor }),
              macos: unusedHost("macos"),
            },
          });
          yield* TestClock.setTime(new Date("1970-01-01T00:10:00Z").getTime());
          // When
          yield* provider.extend(
            { name: "abc123def4567", region: "us" },
            new Date(deadline),
          );
          // Then
          const seen = yield* Ref.get(commands);
          expect(seen).toHaveLength(1);
          expect(seen[0]).toContain(
            "'docker' 'exec' '-u' 'root' 'proofbox-abc123'",
          );
          expect(seen[0]).toContain(written);
          expect(yield* Ref.get(spawned)).toEqual([
            [
              "namespace",
              "namespace/extend-main",
              ["us", "abc123def4567", pushed],
            ],
          ]);
        }).pipe(runtimeConfig("us:abc123def4567")),
    );
  }

  it.effect.each([
    {
      why: "went",
      stderr:
        "Error response from daemon: No such container: proofbox-abc123\n",
    },
    {
      why: "stopped",
      stderr:
        "Error response from daemon: container 7f3c9a1b2d4e is not running\n",
    },
  ])(
    "extend on a Linux Sandbox whose container $why fails as gone",
    ({ stderr }) =>
      Effect.gen(function* () {
        // Given: the container is gone when the Deadline write runs
        const { run } = yield* dockerRun({
          exec: (commandLine, usual) =>
            commandLine.includes("/run/proofbox/.deadline.")
              ? Effect.succeed(exited(1, stderr))
              : usual,
        });
        const { provider } = yield* makeProvider({ run });
        // When
        const error = yield* Effect.flip(
          provider.extend(
            { name: "abc123def4567", region: "us" },
            new Date("1970-01-01T00:25:00Z"),
          ),
        );
        // Then
        expect({ _tag: error._tag, message: error.message }).toEqual({
          _tag: "SandboxGoneError",
          message:
            "Sandbox ns:us:abc123def4567 is gone. Make a new one: proofbox create",
        });
      }).pipe(runtimeConfig("us:abc123def4567")),
  );

  it.effect(
    "a Linux Live view starts x11vnc in the container and forwards port 5900",
    () =>
      Effect.gen(function* () {
        // Given: x11vnc prints the settled password; the forward lands on 50124
        const forwards = yield* Ref.make<ReadonlyArray<string>>([]);
        const host = yield* dockerRun();
        const { provider } = yield* makeProvider({
          openLink: liveLink(host.run, X11VNC_STARTS),
          forward: (ref, port) =>
            Ref.update(forwards, (all) => [
              ...all,
              `portForward ${ref.region}:${ref.name} ${port}`,
            ]).pipe(Effect.as({ port: 50124, gone: Effect.never })),
        });
        const liveView = provider.liveView;
        // When
        const view = yield* liveView === undefined
          ? Effect.die("no liveView")
          : liveView({ name: "abc123def4567", region: "us" });
        // Then
        expect({
          address: view.address,
          password: view.password,
          forwarded: (yield* Ref.get(forwards)).includes(
            "portForward us:abc123def4567 5900",
          ),
        }).toEqual({
          address: "127.0.0.1:50124",
          password: "Pw4xQ9zT",
          forwarded: true,
        });
      }).pipe(Effect.scoped, osRuntimeConfig("linux", "us:abc123def4567")),
  );

  for (const [name, liveError, expected] of [
    [
      "a Linux Live view whose link drops while it starts x11vnc fails link-lost",
      new LinkDroppedError({
        reason:
          "Could not connect to Sandbox ns:us:abc123def4567 over SSH (the ssh link dropped mid-command). Try again in a minute.",
      }),
      {
        _tag: "ProviderUnavailableError",
        message:
          "Could not connect to Sandbox ns:us:abc123def4567 over SSH (the ssh link dropped mid-command). Try again in a minute.",
      },
    ],
    [
      "a Linux Live view on a Sandbox deleted while it starts x11vnc fails gone",
      new SandboxGoneError({ id: "ns:us:abc123def4567" }),
      {
        _tag: "SandboxGoneError",
        message:
          "Sandbox ns:us:abc123def4567 is gone. Make a new one: proofbox create",
      },
    ],
  ] as const) {
    it.live(name, () =>
      Effect.gen(function* () {
        // Given
        const host = yield* dockerRun();
        const { provider } = yield* makeProvider({
          openLink: liveLink(host.run, Stream.fail(liveError)),
          forward: () => Effect.succeed({ port: 50124, gone: Effect.never }),
        });
        const liveView = provider.liveView;
        // When
        const error = yield* (
          liveView === undefined
            ? Effect.die("no liveView")
            : liveView({ name: "abc123def4567", region: "us" })
        ).pipe(Effect.scoped, Effect.flip);
        // Then
        expect({ _tag: error._tag, message: error.message }).toEqual(expected);
      }).pipe(osRuntimeConfig("linux", "us:abc123def4567")),
    );
  }

  it.effect("closing the last Linux Live view stops x11vnc", () =>
    Effect.gen(function* () {
      // Given: x11vnc prints the settled password; each link command is kept
      const host = yield* dockerRun();
      const { provider } = yield* makeProvider({
        openLink: liveLink(host.run, X11VNC_STARTS),
        forward: () => Effect.succeed({ port: 50124, gone: Effect.never }),
      });
      const liveView = provider.liveView;
      // When: a Live view opens and its scope closes
      yield* (
        liveView === undefined
          ? Effect.die("no liveView")
          : liveView({ name: "abc123def4567", region: "us" })
      ).pipe(Effect.scoped);
      // Then
      expect((yield* Ref.get(host.ran)).at(-1)).toContain("pkill -x x11vnc");
    }).pipe(osRuntimeConfig("linux", "us:abc123def4567")),
  );

  it.effect("making the container reads it once", () =>
    Effect.gen(function* () {
      // Given
      const host = yield* dockerRun();
      const { provider } = yield* makeProvider({ run: host.run });
      // When
      yield* provider.create(createOptions());
      // Then
      const ran = yield* Ref.get(host.ran);
      expect({
        inspects: ran.filter((line) => line.startsWith("'docker' 'inspect' "))
          .length,
        deadlineReads: ran.filter((line) =>
          line.endsWith("'cat' '/run/proofbox/deadline'"),
        ).length,
      }).toEqual({ inspects: 1, deadlineReads: 1 });
    }).pipe(runtimeConfig(), Effect.provide(capturedProgress)),
  );

  it.effect("the Linux token check is one host call", () =>
    Effect.gen(function* () {
      // Given
      const host = yield* dockerRun();
      const { provider } = yield* makeProvider({ run: host.run });
      // When
      yield* provider.create(createOptions());
      // Then
      expect(
        (yield* Ref.get(host.ran)).filter(
          (line) =>
            line.includes("/var/run/nsc/token.json") ||
            line.includes("169.254.169.42"),
        ).length,
      ).toBe(1);
    }).pipe(runtimeConfig(), Effect.provide(capturedProgress)),
  );

  for (const { name, code, check } of [
    {
      name: "create refuses and deletes the host when the token file is visible",
      code: 3,
      check: "the token file",
    },
    {
      name: "create refuses and deletes the host when the token service answers",
      code: 4,
      check: "the token service",
    },
  ]) {
    it.effect(name, () =>
      Effect.gen(function* () {
        // When: a create whose token check exits non-zero
        const host = yield* dockerRun({
          exec: (commandLine, usual) =>
            commandLine.includes("/var/run/nsc/token.json")
              ? Effect.succeed(exited(code))
              : usual,
        });
        const refused = yield* refusedCreate({ run: host.run });
        // Then
        expect(refused.message).toBe(
          `Sandbox ns:us:abc123def4567 can reach the Namespace workload token (${check}); deleted the host and refused the Sandbox`,
        );
        expect(refused.calls).toContain("destroy us abc123def4567");
      }).pipe(runtimeConfig(), Effect.provide(capturedProgress)),
    );
  }

  it.effect(
    "create from a known Fingerprint runs the Snapshot image and keeps it and its Base 336h",
    () =>
      Effect.gen(function* () {
        // Given: the registry has the Snapshot and its Base
        const host = yield* dockerRun();
        const { provider, calls } = yield* makeProvider({ run: host.run });
        // When
        const info = yield* provider.create(
          createOptions({ snapshot: "22d0cf15eb8e" }),
        );
        // Then
        const ran = yield* Ref.get(host.ran);
        expect({
          image: lastArgs(ran, "run")[0],
          snapshot: info.snapshot,
          expiry: yield* expiries(calls),
          pulls: lastArgs(ran, "pull"),
        }).toEqual({
          image: "nscr.io/tenant_x/proofbox-snapshot-linux:22d0cf15eb8e",
          snapshot: "22d0cf15eb8e",
          expiry: [
            "ensureImageExpiry proofbox-snapshot-linux sha256:ab12 336",
            ...BASE_EXPIRY,
          ],
          pulls: ["nscr.io/tenant_x/proofbox-snapshot-linux:22d0cf15eb8e"],
        });
      }).pipe(runtimeConfig(), Effect.provide(capturedProgress)),
  );

  it.effect("create from an unknown Fingerprint runs the Base image", () =>
    Effect.gen(function* () {
      // Given: the registry has no such Snapshot
      const host = yield* dockerRun({
        pull: () =>
          Effect.succeed(
            exited(1, "Error response from daemon: manifest unknown\n"),
          ),
      });
      const { provider, calls } = yield* makeProvider({ run: host.run });
      // When
      const info = yield* provider.create(
        createOptions({ snapshot: "22d0cf15eb8e" }),
      );
      // Then
      expect({
        baseImage: BASE_IMAGE.test(
          lastArgs(yield* Ref.get(host.ran), "run")[0] ?? "",
        ),
        snapshot: info.snapshot,
        expiry: yield* expiries(calls),
        stderr: yield* stderrText,
      }).toEqual({
        baseImage: true,
        snapshot: undefined,
        expiry: BASE_EXPIRY,
        stderr:
          "proofbox: installing sshd\nproofbox: starting sshd\nproofbox: reading the Namespace tenant\nproofbox: pulling the Snapshot\nproofbox: creating docker Sandbox\nproofbox: checking the Namespace token is out of reach\n",
      });
    }).pipe(runtimeConfig(), Effect.provide(capturedProgress)),
  );

  it.effect("a create that builds the Base keeps every Base digest 336h", () =>
    Effect.gen(function* () {
      // Given: no Base on the host or in the registry, so create builds it
      const host = yield* dockerRun({
        image: () =>
          Effect.succeed(
            exited(1, "Error response from daemon: No such image\n"),
          ),
        pull: () =>
          Effect.succeed(
            exited(1, "Error response from daemon: manifest unknown\n"),
          ),
      });
      const { provider, calls } = yield* makeProvider({
        openLink: liveLink(
          host.run,
          Stream.fromIterable<ExecEvent>([{ _tag: "Exit", code: 0 }]),
        ),
      });
      // When
      yield* provider.create(createOptions());
      // Then
      expect({
        pushed: lastArgs(yield* Ref.get(host.ran), "push").map((tag) =>
          BASE_IMAGE.test(tag),
        ),
        expiry: yield* expiries(calls),
      }).toEqual({ pushed: [true], expiry: BASE_EXPIRY });
    }).pipe(runtimeConfig(), Effect.provide(capturedProgress)),
  );

  it.effect("a create that pulls the Base keeps every Base digest 336h", () =>
    Effect.gen(function* () {
      // Given: the registry has the Base, the host does not
      const host = yield* dockerRun({
        image: () =>
          Effect.succeed(
            exited(1, "Error response from daemon: No such image\n"),
          ),
      });
      const { provider, calls } = yield* makeProvider({ run: host.run });
      // When
      yield* provider.create(createOptions());
      // Then
      const ran = yield* Ref.get(host.ran);
      expect({
        pulled: lastArgs(ran, "pull").map((tag) => BASE_IMAGE.test(tag)),
        pushed: lastArgs(ran, "push"),
        expiry: yield* expiries(calls),
      }).toEqual({ pulled: [true], pushed: [], expiry: BASE_EXPIRY });
    }).pipe(runtimeConfig(), Effect.provide(capturedProgress)),
  );

  it.effect(
    "a create from a Snapshot skips the Base expiry when the registry has no Base",
    () =>
      Effect.gen(function* () {
        // Given: the registry has the Snapshot but not its Base
        const host = yield* dockerRun({
          buildx: () => Effect.succeed(exited(1, "ERROR: manifest unknown\n")),
        });
        const { provider, calls } = yield* makeProvider({ run: host.run });
        // When
        yield* provider.create(createOptions({ snapshot: "22d0cf15eb8e" }));
        // Then
        expect({
          expiry: yield* expiries(calls),
          stderr: yield* stderrText,
        }).toEqual({
          expiry: ["ensureImageExpiry proofbox-snapshot-linux sha256:ab12 336"],
          stderr:
            "proofbox: installing sshd\nproofbox: starting sshd\nproofbox: reading the Namespace tenant\nproofbox: pulling the Snapshot\nproofbox: creating docker Sandbox\nproofbox: checking the Namespace token is out of reach\n",
        });
      }).pipe(runtimeConfig(), Effect.provide(capturedProgress)),
  );

  it.effect(
    "a failed Base expiry call warns and the Sandbox still starts",
    () =>
      Effect.gen(function* () {
        // Given: a token that cannot update registry images
        const { provider } = yield* makeProvider({
          answers: {
            ensureImageExpiry: () =>
              Effect.fail(
                new TokenPermissionError({
                  provider: "namespace",
                  call: "ContainerRegistryService.UpdateImageLifetime",
                  need: "update registry images",
                }),
              ),
          },
        });
        // When
        const info = yield* provider.create(createOptions());
        // Then
        expect({ name: info.name, stderr: yield* stderrText }).toEqual({
          name: "abc123def4567",
          stderr:
            "proofbox: installing sshd\nproofbox: starting sshd\nproofbox: reading the Namespace tenant\nproofbox: creating docker Sandbox\nproofbox: checking the Namespace token is out of reach\nproofbox: could not set the Base image expiry (This Namespace token lacks permission for ContainerRegistryService.UpdateImageLifetime. Use a token that can update registry images.)\n",
        });
      }).pipe(runtimeConfig(), Effect.provide(capturedProgress)),
  );

  it.effect(
    "a failed expiry call on one Base digest still keeps the other digests",
    () =>
      Effect.gen(function* () {
        // Given: the registry refuses the index once
        const { provider, calls } = yield* makeProvider({
          answers: {
            ensureImageExpiry: (_repository, digest) =>
              digest === "sha256:ba5e"
                ? Effect.fail(
                    new ProviderUnavailableError({
                      provider: "namespace",
                      reason: "the Registry did not answer",
                    }),
                  )
                : Effect.void,
          },
        });
        // When
        yield* provider.create(createOptions());
        // Then
        expect({
          expiry: yield* expiries(calls),
          stderr: yield* stderrText,
        }).toEqual({
          expiry: BASE_EXPIRY,
          stderr:
            "proofbox: installing sshd\nproofbox: starting sshd\nproofbox: reading the Namespace tenant\nproofbox: creating docker Sandbox\nproofbox: checking the Namespace token is out of reach\nproofbox: could not set the Base image expiry (the Registry did not answer)\n",
        });
      }).pipe(runtimeConfig(), Effect.provide(capturedProgress)),
  );

  it.effect("a failed Snapshot pull warns and runs the Base image", () =>
    Effect.gen(function* () {
      // Given: the registry does not answer
      const host = yield* dockerRun({
        pull: () => Effect.succeed(exited(1, "dial tcp: i/o timeout\n")),
      });
      const { provider } = yield* makeProvider({ run: host.run });
      // When
      yield* provider.create(createOptions({ snapshot: "22d0cf15eb8e" }));
      // Then
      expect({
        stderr: yield* stderrText,
        baseImage: BASE_IMAGE.test(
          lastArgs(yield* Ref.get(host.ran), "run")[0] ?? "",
        ),
      }).toEqual({
        stderr:
          "proofbox: installing sshd\nproofbox: starting sshd\nproofbox: reading the Namespace tenant\nproofbox: pulling the Snapshot\nproofbox: could not pull the Snapshot (Provider namespace failed: docker pull failed: dial tcp: i/o timeout); running the Setup script\nproofbox: creating docker Sandbox\nproofbox: checking the Namespace token is out of reach\n",
        baseImage: true,
      });
    }).pipe(runtimeConfig(), Effect.provide(capturedProgress)),
  );

  it.effect(
    "a Linux create from a Snapshot starts the Keeper before the pull",
    () =>
      Effect.gen(function* () {
        // Given: a Keeper starter that notes the pulls so far
        const host = yield* dockerRun();
        const { provider } = yield* makeProvider({ run: host.run });
        const pulls = Effect.map(
          Ref.get(host.ran),
          (ran) => lastArgs(ran, "pull").length,
        );
        const pullsWhenKeeperStarted = yield* Ref.make<number | undefined>(
          undefined,
        );
        const startKeeper = () =>
          Effect.flatMap(pulls, (count) =>
            Ref.set(pullsWhenKeeperStarted, count),
          );
        // When
        yield* provider.create(
          createOptions({ snapshot: "22d0cf15eb8e", startKeeper }),
        );
        // Then
        expect({
          pullsWhenKeeperStarted: yield* Ref.get(pullsWhenKeeperStarted),
          pullsAfterCreate: yield* pulls,
        }).toEqual({ pullsWhenKeeperStarted: 0, pullsAfterCreate: 1 });
      }).pipe(runtimeConfig(), Effect.provide(capturedProgress)),
  );

  it.effect(
    "create gives the early Keeper the prepare limit as its give-up time",
    () =>
      Effect.gen(function* () {
        // Given: a 1 s prepare limit, the clock at 0
        const { provider } = yield* makeProvider();
        const given = yield* Ref.make<number | undefined>(undefined);
        const startKeeper = (_ref: SandboxRef, giveUpAt: Date) =>
          Ref.set(given, giveUpAt.getTime());
        // When
        yield* provider.create(
          createOptions({ snapshot: "22d0cf15eb8e", startKeeper }),
        );
        // Then
        expect(yield* Ref.get(given)).toBe(1000);
      }).pipe(prepConfig("1s"), Effect.provide(capturedProgress)),
  );

  it.effect(
    "a Linux create from a Snapshot sets both expiries while it makes the container",
    () =>
      Effect.gen(function* () {
        // Given: each expiry call waits for the container, and the
        // container waits for both expiries to start
        const snapshotStarted = yield* Deferred.make<void>();
        const baseStarted = yield* Deferred.make<void>();
        const containerMade = yield* Deferred.make<void>();
        const host = yield* dockerRun({
          run: (_commandLine, usual) =>
            Deferred.await(snapshotStarted).pipe(
              Effect.zipRight(Deferred.await(baseStarted)),
              Effect.zipRight(Deferred.succeed(containerMade, undefined)),
              Effect.zipRight(usual),
            ),
        });
        const { provider, calls } = yield* makeProvider({
          run: host.run,
          answers: {
            ensureImageExpiry: (_repository, digest) =>
              Deferred.succeed(
                digest === "sha256:ab12" ? snapshotStarted : baseStarted,
                undefined,
              ).pipe(Effect.zipRight(Deferred.await(containerMade))),
          },
        });
        // When
        const info = yield* provider.create(
          createOptions({ snapshot: "22d0cf15eb8e" }),
        );
        // Then
        expect({
          snapshot: info.snapshot,
          expiries: (yield* expiries(calls)).length,
        }).toEqual({
          snapshot: "22d0cf15eb8e",
          expiries: 4,
        });
      }).pipe(runtimeConfig(), Effect.provide(capturedProgress)),
  );

  it.effect(
    "a create whose Snapshot expiry fails warns and still makes the Sandbox",
    () =>
      Effect.gen(function* () {
        // Given: a token that cannot update the Snapshot image
        const { provider } = yield* makeProvider({
          answers: {
            ensureImageExpiry: (_repository, digest) =>
              digest === "sha256:ab12"
                ? Effect.fail(
                    new TokenPermissionError({
                      provider: "namespace",
                      call: "ContainerRegistryService.UpdateImageLifetime",
                      need: "update registry images",
                    }),
                  )
                : Effect.void,
          },
        });
        // When
        const info = yield* provider.create(
          createOptions({ snapshot: "22d0cf15eb8e" }),
        );
        // Then
        expect({ name: info.name, stderr: yield* stderrText }).toEqual({
          name: "abc123def4567",
          stderr:
            "proofbox: installing sshd\nproofbox: starting sshd\nproofbox: reading the Namespace tenant\nproofbox: pulling the Snapshot\nproofbox: could not set the Snapshot expiry (This Namespace token lacks permission for ContainerRegistryService.UpdateImageLifetime. Use a token that can update registry images.)\nproofbox: creating docker Sandbox\nproofbox: checking the Namespace token is out of reach\n",
        });
      }).pipe(runtimeConfig(), Effect.provide(capturedProgress)),
  );

  it.effect(
    "a Linux create from a Snapshot prints a line for each prep step",
    () =>
      Effect.gen(function* () {
        // Given: every command on the link succeeds
        const { provider } = yield* makeProvider();
        // When
        yield* provider.create(createOptions({ snapshot: "22d0cf15eb8e" }));
        // Then
        expect(yield* stderrText).toBe(
          "proofbox: installing sshd\nproofbox: starting sshd\nproofbox: reading the Namespace tenant\nproofbox: pulling the Snapshot\nproofbox: creating docker Sandbox\nproofbox: checking the Namespace token is out of reach\n",
        );
      }).pipe(runtimeConfig(), Effect.provide(capturedProgress)),
  );

  it.effect(
    "a create whose host takes longer than the Max life fails and deletes the host",
    () =>
      Effect.gen(function* () {
        // When: Namespace takes 40 s to make the host; the Max life is 30 s
        const waiting = yield* Deferred.make<void>();
        const timed = yield* timedCreate(
          { answers: { wait: slowWait(waiting, Duration.seconds(40)) } },
          createOptions({
            idle: Duration.minutes(10),
            maxLife: Duration.seconds(30),
          }),
          { stuck: waiting, by: Duration.seconds(40) },
        );
        // Then
        expect({
          message: failureMessage(yield* Fiber.await(timed.fiber)),
          destroys: destroys(yield* callLines(timed.calls)),
        }).toEqual({
          message:
            "Provider namespace failed: making the host took the whole Max life; try a larger --max-life",
          destroys: ["destroy us abc123def4567"],
        });
      }).pipe(prepConfig(), Effect.provide(capturedProgress)),
  );

  it.effect(
    "a create whose host is not made in time names the wait in minutes and seconds",
    () =>
      Effect.gen(function* () {
        // When: Namespace takes 5 min to make the host; the create limit is 90s
        const waiting = yield* Deferred.make<void>();
        const timed = yield* timedCreate(
          { answers: { wait: slowWait(waiting, Duration.minutes(5)) } },
          createOptions({ idle: Duration.minutes(10) }),
          { stuck: waiting, by: Duration.seconds(90) },
        );
        // Then
        expect(failureMessage(yield* Fiber.await(timed.fiber))).toBe(
          "Namespace did not make the host in 1m 30s; deleted any half-made host. Try again",
        );
      }).pipe(prepConfig(undefined, "90s"), Effect.provide(capturedProgress)),
  );

  it.effect(
    "a Linux create whose docker pull never ends stops at the prep limit and deletes the host",
    () =>
      Effect.gen(function* () {
        // Given: a Docker pull that never ends; the prep limit is 1s
        const stuck = yield* Deferred.make<void>();
        const host = yield* dockerRun(stalledPull(stuck));
        // When
        const timed = yield* timedCreate(
          { run: host.run },
          createOptions({ snapshot: "22d0cf15eb8e" }),
          { stuck, by: Duration.seconds(1) },
        );
        // Then
        expect({
          message: failureMessage(yield* Fiber.await(timed.fiber)),
          destroys: destroys(yield* callLines(timed.calls)),
        }).toEqual({
          message:
            "Namespace did not prepare the host in 1s (stuck at: pulling the Snapshot); deleted the host. Try again",
          destroys: ["destroy us abc123def4567"],
        });
      }).pipe(prepConfig("1s"), Effect.provide(capturedProgress)),
  );

  it.effect(
    "a macOS create whose prep never ends stops at the prep limit and deletes the host",
    () =>
      Effect.gen(function* () {
        // Given: a Mac host whose prepare never ends; the prep limit is 1s
        const stuck = yield* Deferred.make<void>();
        // When
        const timed = yield* timedCreate(
          { macos: stuckMacHost(stuck, "installing the Tool bundle") },
          createOptions({ os: "macos", idle: Duration.minutes(10) }),
          { stuck, by: Duration.seconds(1) },
        );
        // Then
        expect({
          message: failureMessage(yield* Fiber.await(timed.fiber)),
          destroys: destroys(yield* callLines(timed.calls)),
        }).toEqual({
          message:
            "Namespace did not prepare the host in 1s (stuck at: installing the Tool bundle); deleted the host. Try again",
          destroys: ["destroy us abc123def4567"],
        });
      }).pipe(prepConfig("1s"), Effect.provide(capturedProgress)),
  );

  it.effect(
    "a prep timeout deletes the host without waiting for cleanup on it",
    () =>
      Effect.gen(function* () {
        // Given: a Mac host whose prep never ends, and whose cleanup on an
        // interrupt never ends either, as a `docker rm -f` on a stuck
        // Docker would; the prep limit is 1s
        const stuck = yield* Deferred.make<void>();
        // When
        const timed = yield* timedCreate(
          { macos: stuckMacHost(stuck, "creating docker Sandbox", true) },
          createOptions({ os: "macos", idle: Duration.minutes(10) }),
          { stuck, by: Duration.seconds(1) },
        );
        // Then
        expect({
          message: failureMessage(yield* Fiber.await(timed.fiber)),
          destroys: destroys(yield* callLines(timed.calls)),
        }).toEqual({
          message:
            "Namespace did not prepare the host in 1s (stuck at: creating docker Sandbox); deleted the host. Try again",
          destroys: ["destroy us abc123def4567"],
        });
      }).pipe(prepConfig("1s"), Effect.provide(capturedProgress)),
  );

  it.effect(
    "Ctrl-C during the prep timeout's delete still deletes the host",
    () =>
      Effect.gen(function* () {
        // Given: a stalled `docker pull`, and a first delete that never ends
        const stuck = yield* Deferred.make<void>();
        const deleting = yield* Deferred.make<void>();
        const host = yield* dockerRun(stalledPull(stuck));
        const timed = yield* timedCreate(
          {
            run: host.run,
            answers: {
              destroy: () =>
                Deferred.succeed(deleting, undefined).pipe(
                  Effect.flatMap((first) =>
                    first ? Effect.never : Effect.void,
                  ),
                ),
            },
          },
          createOptions({ snapshot: "22d0cf15eb8e" }),
          { stuck, by: Duration.seconds(1) },
        );
        yield* Deferred.await(deleting);
        // When: Ctrl-C while that first delete runs
        yield* Fiber.interrupt(timed.fiber);
        // Then: cleanup sends the delete again
        expect(destroys(yield* callLines(timed.calls))).toEqual([
          "destroy us abc123def4567",
          "destroy us abc123def4567",
        ]);
      }).pipe(prepConfig("1s"), Effect.provide(capturedProgress)),
  );

  it.effect("a create stopped by the prep limit extends the host no more", () =>
    Effect.gen(function* () {
      // Given: a Docker pull that never ends; the prep limit is 1s
      const stuck = yield* Deferred.make<void>();
      const host = yield* dockerRun(stalledPull(stuck));
      const timed = yield* timedCreate(
        { run: host.run },
        createOptions({ snapshot: "22d0cf15eb8e" }),
        { stuck, by: Duration.seconds(1) },
      );
      const ended = yield* Fiber.await(timed.fiber);
      const atEnd = extendCalls(yield* callLines(timed.calls));
      // When
      yield* TestClock.adjust(Duration.minutes(2));
      // Then
      expect({
        ended: Exit.isFailure(ended),
        extends: extendCalls(yield* callLines(timed.calls)),
      }).toEqual({ ended: true, extends: atEnd });
    }).pipe(prepConfig("1s"), Effect.provide(capturedProgress)),
  );

  it.effect("a create whose prep runs on records each Deadline it pushes", () =>
    Effect.gen(function* () {
      // Given: a Docker pull that never ends; each host extend lands in a queue
      const stuck = yield* Deferred.make<void>();
      const host = yield* dockerRun(stalledPull(stuck));
      const extended = yield* Queue.unbounded<number>();
      const { provider } = yield* makeProvider({
        run: host.run,
        answers: {
          extend: (_region, _name, seconds) =>
            Queue.offer(extended, seconds).pipe(Effect.asVoid),
        },
      });
      // When: the keep-alive ticks at 0 s and again at 15 s
      yield* Effect.fork(
        provider.create(createOptions({ snapshot: "22d0cf15eb8e" })),
      );
      yield* Deferred.await(stuck);
      yield* Queue.take(extended);
      yield* TestClock.adjust(Duration.seconds(15));
      yield* Queue.take(extended);
      // Then: 15 s + 15 m idle + 60 s grace
      expect(yield* nodeFs.readFileString((yield* sandboxPaths).deadline)).toBe(
        "975\n",
      );
    }).pipe(prepConfig(), Effect.provide(capturedProgress)),
  );

  it.effect("with no prep setting a stalled create stops at 15 minutes", () =>
    Effect.gen(function* () {
      // When: a Docker pull that never ends; no prep setting
      const stuck = yield* Deferred.make<void>();
      const host = yield* dockerRun(stalledPull(stuck));
      const timed = yield* timedCreate(
        { run: host.run },
        createOptions({ snapshot: "22d0cf15eb8e" }),
        { stuck, by: Duration.minutes(14) },
      );
      const at14 = yield* Fiber.poll(timed.fiber);
      yield* TestClock.adjust(Duration.minutes(1));
      const at15 = yield* Fiber.await(timed.fiber);
      // Then
      expect({
        at14: Option.isSome(at14),
        at15: failureMessage(at15),
      }).toEqual({
        at14: false,
        at15: "Namespace did not prepare the host in 15m (stuck at: pulling the Snapshot); deleted the host. Try again",
      });
    }).pipe(prepConfig(), Effect.provide(capturedProgress)),
  );

  it.effect("a prep timeout whose delete fails says the host may be left", () =>
    Effect.gen(function* () {
      // Given: a stalled `docker pull`, and every delete fails as unreachable
      const stuck = yield* Deferred.make<void>();
      const host = yield* dockerRun(stalledPull(stuck));
      // When
      const timed = yield* timedCreate(
        {
          run: host.run,
          answers: {
            destroy: () =>
              Effect.fail(
                new ProviderUnavailableError({
                  provider: "namespace",
                  reason:
                    "Could not reach Namespace. Check your network and try again.",
                }),
              ),
          },
        },
        createOptions({ snapshot: "22d0cf15eb8e" }),
        { stuck, by: Duration.seconds(1) },
      );
      // Then
      const message = failureMessage(yield* Fiber.await(timed.fiber));
      expect({
        stderr: yield* stderrText,
        message,
        destroys: destroys(yield* callLines(timed.calls)),
      }).toEqual({
        stderr:
          "proofbox: installing sshd\nproofbox: starting sshd\nproofbox: reading the Namespace tenant\nproofbox: pulling the Snapshot\nproofbox: could not delete the host this create started; it may be left. Run: proofbox list\n",
        message:
          "Namespace did not prepare the host in 1s (stuck at: pulling the Snapshot). Try again",
        destroys: ["destroy us abc123def4567"],
      });
    }).pipe(prepConfig("1s"), Effect.provide(capturedProgress)),
  );

  it.effect(
    "save commits the container, pushes it under its Fingerprint, and keeps it 336h",
    () =>
      Effect.gen(function* () {
        // Given: every command on the link succeeds
        const host = yield* dockerRun();
        const { provider, calls } = yield* makeProvider({ run: host.run });
        // When
        yield* saveSnapshot(provider);
        // Then
        expect({
          pushed: (yield* Ref.get(host.ran)).filter(
            (line) =>
              line.startsWith("'docker' 'commit'") ||
              line.startsWith("'docker' 'push'"),
          ),
          expiry: yield* expiries(calls),
        }).toEqual({
          pushed: [
            "'docker' 'commit' '--pause=false' 'proofbox-abc123' 'nscr.io/tenant_x/proofbox-snapshot-linux:22d0cf15eb8e'",
            "'docker' 'push' 'nscr.io/tenant_x/proofbox-snapshot-linux:22d0cf15eb8e'",
          ],
          expiry: ["ensureImageExpiry proofbox-snapshot-linux sha256:ab12 336"],
        });
      }).pipe(
        runtimeConfig("us:abc123def4567"),
        Effect.provide(capturedProgress),
      ),
  );

  it.effect(
    "a save whose Snapshot expiry call fails warns and still saves",
    () =>
      Effect.gen(function* () {
        // Given: the registry does not answer the Snapshot's expiry call
        const { provider } = yield* makeProvider({
          answers: {
            ensureImageExpiry: (_repository, digest) =>
              digest === "sha256:ab12"
                ? Effect.fail(
                    new ProviderUnavailableError({
                      provider: "namespace",
                      reason: "the Registry did not answer",
                    }),
                  )
                : Effect.void,
          },
        });
        // When
        yield* saveSnapshot(provider);
        // Then
        expect(yield* stderrText).toBe(
          "proofbox: could not set the Snapshot expiry (the Registry did not answer)\n",
        );
      }).pipe(
        runtimeConfig("us:abc123def4567"),
        Effect.provide(capturedProgress),
      ),
  );

  it.effect("a failed push fails save with the docker error", () =>
    Effect.gen(function* () {
      // Given: the registry refuses the push
      const host = yield* dockerRun({
        push: () =>
          Effect.succeed(
            exited(1, "denied: requested access to the resource is denied\n"),
          ),
      });
      const { provider, calls } = yield* makeProvider({ run: host.run });
      // When
      const error = yield* Effect.flip(saveSnapshot(provider));
      // Then
      expect({
        message: error.message,
        expiry: yield* expiries(calls),
      }).toEqual({
        message:
          "Provider namespace failed: docker push failed: denied: requested access to the resource is denied",
        expiry: [],
      });
    }).pipe(
      runtimeConfig("us:abc123def4567"),
      Effect.provide(capturedProgress),
    ),
  );

  it.effect("a failed commit fails save with the docker commit error", () =>
    Effect.gen(function* () {
      // Given: Docker cannot commit the container
      const host = yield* dockerRun({
        commit: () =>
          Effect.succeed(
            exited(
              1,
              "Error response from daemon: No such container: proofbox-abc123\n",
            ),
          ),
      });
      const { provider, calls } = yield* makeProvider({ run: host.run });
      // When
      const error = yield* Effect.flip(saveSnapshot(provider));
      // Then
      expect({
        message: error.message,
        pushed: lastArgs(yield* Ref.get(host.ran), "push"),
        expiry: yield* expiries(calls),
      }).toEqual({
        message:
          "Provider namespace failed: docker commit failed: Error response from daemon: No such container: proofbox-abc123",
        pushed: [],
        expiry: [],
      });
    }).pipe(
      runtimeConfig("us:abc123def4567"),
      Effect.provide(capturedProgress),
    ),
  );

  it.effect("create in the login's region returns a region id", () =>
    Effect.gen(function* () {
      // Given: a login whose token carries no region
      const { provider, calls } = yield* makeProvider();
      // When
      const info = yield* provider.create(createOptions());
      // Then
      expect({ name: info.name, region: info.region }).toEqual({
        name: "abc123def4567",
        region: "us",
      });
      expect((yield* callLines(calls)).slice(0, 2)).toEqual([
        "create us",
        "wait us abc123def4567",
      ]);
    }).pipe(runtimeConfig(), Effect.provide(capturedProgress)),
  );

  it.effect("create marks a Linux host once its Sandbox is made", () =>
    Effect.gen(function* () {
      // Given: a link that keeps every command it runs
      const host = yield* dockerRun();
      const { provider } = yield* makeProvider({ run: host.run });
      // When
      yield* provider.create(createOptions());
      // Then: the last command on the host is the mark
      expect((yield* Ref.get(host.ran)).at(-1)).toBe(
        'touch "$HOME/.proofbox-made"',
      );
    }).pipe(runtimeConfig(), Effect.provide(capturedProgress)),
  );

  it.scoped(
    "Linux create installs sshd over the gateway, then makes the Sandbox over sshd as root",
    () =>
      Effect.gen(function* () {
        // Given: links that keep their route and every line they run
        const runtime = yield* scopedTempDir("proofbox-runtime-");
        const host = yield* dockerRun();
        const route = yield* routedLinks(host.run);
        const { provider } = yield* makeProvider({ openLink: route.openLink });
        // When
        yield* provider.create(createOptions()).pipe(withRuntime(runtime));
        // Then
        const pub = (yield* nodeFs.readFileString(
          join(runtime, "ns-us:abc123def4567.key.pub"),
        )).trim();
        const pin = join(runtime, "ns-us:abc123def4567.sshd-known-hosts");
        const routed = yield* Ref.get(route.routed);
        expect({
          links: yield* Ref.get(route.links),
          install: routed[0],
          startOn: routed[1]?.[0],
          authorizes: routed[1]?.[1].includes(
            `printf '%s\\n' '${pub}' >> ~/.ssh/authorized_keys`,
          ),
          starts: routed[1]?.[1].includes(
            '/usr/sbin/sshd -o ListenAddress=127.0.0.1:22 -o PidFile=/run/proofbox-sshd.pid -o PermitRootLogin=prohibit-password -o PasswordAuthentication=no -o "SetEnv=PATH=$PATH"',
          ),
          later: [...new Set(routed.slice(2).map(([to]) => to))],
          last: routed.at(-1)?.[1],
          pin: yield* nodeFs.readFileString(pin),
          mode: (yield* nodeFs.stat(pin)).mode & 0o777,
        }).toEqual({
          links: ["cli gateway", "cli sshd root"],
          install: ["gateway", "apk add -q openssh-server"],
          startOn: "gateway",
          authorizes: true,
          starts: true,
          later: ["sshd"],
          last: 'touch "$HOME/.proofbox-made"',
          pin: "127.0.0.1 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeSshdHostKey\n",
          mode: 0o600,
        });
      }).pipe(Effect.provide(capturedProgress)),
  );

  for (const { step, run, sshdDown, links } of [
    {
      step: "installed",
      run: (line: string) =>
        line === "apk add -q openssh-server"
          ? Effect.succeed({ exitCode: 1, stdout: "", stderr: "" })
          : tenantRun(line),
      sshdDown: false,
      links: ["cli gateway"],
    },
    {
      step: "started",
      run: (line: string) =>
        line.includes("/usr/sbin/sshd")
          ? Effect.succeed({ exitCode: 255, stdout: "", stderr: "" })
          : tenantRun(line),
      sshdDown: false,
      links: ["cli gateway"],
    },
    {
      step: "reached",
      run: tenantRun,
      sshdDown: true,
      links: ["cli gateway", "cli sshd root"],
    },
  ]) {
    it.effect(
      `a Linux host whose sshd cannot be ${step} fails create and deletes the Sandbox`,
      () =>
        Effect.gen(function* () {
          // Given: one sshd step that fails
          const route = yield* routedLinks(run, sshdDown);
          // When
          const refused = yield* refusedCreate({ openLink: route.openLink });
          // Then
          expect({
            message: refused.message,
            destroyed: refused.calls.includes("destroy us abc123def4567"),
            links: yield* Ref.get(route.links),
          }).toEqual({
            message: `Sandbox ns:us:abc123def4567 failed the sshd step (sshd cannot be ${step}); deleted the Sandbox`,
            destroyed: true,
            links,
          });
        }).pipe(runtimeConfig(), Effect.provide(capturedProgress)),
    );
  }

  it.effect(
    "a call on a Linux Sandbox with no pinned sshd host key says an older proofbox made it",
    () =>
      Effect.gen(function* () {
        // Given: a Linux Sandbox this machine never pinned an sshd key for
        const route = yield* routedLinks(tenantRun);
        const { provider } = yield* makeProvider({ openLink: route.openLink });
        // When
        const error = yield* Effect.flip(
          provider.get({ name: "abc123def4567", region: "us" }),
        );
        // Then
        expect({
          tag: error._tag,
          message: error.message,
          links: yield* Ref.get(route.links),
        }).toEqual({
          tag: "ProviderUnavailableError",
          message:
            "Sandbox ns:us:abc123def4567 was made by an older proofbox, or on another machine, so this machine cannot reach its sshd. Delete it and create a new one. Run: proofbox delete ns:us:abc123def4567",
          links: [],
        });
      }).pipe(osRuntimeConfig("linux"), Effect.provide(capturedProgress)),
  );

  it.effect("create goes to the region of an eu login", () =>
    Effect.gen(function* () {
      // Given: a login in eu
      const { provider, calls } = yield* makeProvider({ region: "eu" });
      // When
      const info = yield* provider.create(createOptions());
      // Then
      expect({ name: info.name, region: info.region }).toEqual({
        name: "abc123def4567",
        region: "eu",
      });
      expect((yield* callLines(calls)).slice(0, 2)).toEqual([
        "create eu",
        "wait eu abc123def4567",
      ]);
    }).pipe(runtimeConfig(), Effect.provide(capturedProgress)),
  );

  it.effect(
    "delete of a us Sandbox goes to us after the login moved to eu",
    () =>
      Effect.gen(function* () {
        // Given: a us Sandbox in eu's login
        const { provider, calls } = yield* makeProvider({
          region: "eu",
          instances: [
            { id: "abc123def4567", labels: { "proofbox.os": "linux" } },
          ],
        });
        // When
        const outcome = yield* provider.delete({
          name: "abc123def4567",
          region: "us",
        });
        // Then: us was asked, never eu
        expect(outcome).toBe("deleted");
        expect(yield* callLines(calls)).toEqual([
          "list us",
          "list us",
          "destroy us abc123def4567",
        ]);
      }).pipe(runtimeConfig(), Effect.provide(capturedProgress)),
  );

  it.scoped("delete removes every local file of the host", () =>
    Effect.gen(function* () {
      // Given: every local file a host can have
      const runtime = yield* scopedTempDir("proofbox-runtime-");
      for (const suffix of [
        ".key",
        ".key.pub",
        ".max-life",
        ".deadline",
        ".os",
        ".ctl",
        ".sock",
        ".sshkey",
        ".sshtarget",
        ".known-hosts",
        ".sshd-known-hosts",
      ]) {
        yield* nodeFs.writeFileString(
          join(runtime, `ns-us:abc123def4567${suffix}`),
          "",
        );
      }
      const { provider } = yield* makeProvider({
        instances: [
          { id: "abc123def4567", labels: { "proofbox.os": "linux" } },
        ],
      });
      // When: deleted twice, so the second finds the files gone
      const ref = { name: "abc123def4567", region: "us" };
      yield* provider.delete(ref).pipe(withRuntime(runtime));
      yield* provider.delete(ref).pipe(withRuntime(runtime));
      // Then
      expect(
        (yield* nodeFs.readDirectory(runtime)).filter((name) =>
          name.startsWith("ns-us:abc123def4567"),
        ),
      ).toEqual([]);
    }).pipe(Effect.provide(capturedProgress)),
  );

  it.scoped(
    "list removes the local files of a gone host ten minutes old, and keeps the rest",
    () =>
      Effect.gen(function* () {
        // Given: one listed host and two gone ones, 11 and 5 minutes old
        const runtime = yield* scopedTempDir("proofbox-runtime-");
        yield* TestClock.setTime(Date.parse("2026-12-01T12:00:00Z"));
        for (const [name, mtime] of [
          ["abc123def4567", "2026-12-01T11:49:00Z"],
          ["dead00000000a", "2026-12-01T11:49:00Z"],
          ["new000000000b", "2026-12-01T11:55:00Z"],
        ] as const) {
          for (const suffix of [
            ".key",
            ".key.pub",
            ".max-life",
            ".deadline",
            ".sshd-known-hosts",
          ]) {
            const file = join(runtime, `ns-us:${name}${suffix}`);
            yield* nodeFs.writeFileString(file, "");
            yield* nodeFs.utimes(file, new Date(mtime), new Date(mtime));
          }
        }
        const { provider } = yield* makeProvider({
          instances: [
            {
              id: "abc123def4567",
              labels: { "proofbox.os": "linux" },
              region: "us",
            },
          ],
        });
        // When: the list's answer is not this test's
        yield* provider.list.pipe(withRuntime(runtime), Effect.ignore);
        // Then
        expect(
          (yield* nodeFs.readDirectory(runtime))
            .filter((name) => name.startsWith("ns-us:"))
            .sort(),
        ).toEqual([
          "ns-us:abc123def4567.deadline",
          "ns-us:abc123def4567.key",
          "ns-us:abc123def4567.key.pub",
          "ns-us:abc123def4567.max-life",
          "ns-us:abc123def4567.sshd-known-hosts",
          "ns-us:new000000000b.deadline",
          "ns-us:new000000000b.key",
          "ns-us:new000000000b.key.pub",
          "ns-us:new000000000b.max-life",
          "ns-us:new000000000b.sshd-known-hosts",
        ]);
      }).pipe(Effect.provide(capturedProgress)),
  );

  it.scoped(
    "a create that fails after the host is stored leaves no local file of the host",
    () =>
      Effect.gen(function* () {
        // Given: an sshd that does not answer, after the host files are written
        const runtime = yield* scopedTempDir("proofbox-runtime-");
        const route = yield* routedLinks(tenantRun, true);
        // When
        yield* refusedCreate({ openLink: route.openLink }).pipe(
          withRuntime(runtime),
        );
        // Then
        expect(
          (yield* nodeFs.readDirectory(runtime)).filter((name) =>
            name.startsWith("ns-"),
          ),
        ).toEqual([]);
      }).pipe(Effect.provide(capturedProgress)),
  );

  // Live clock: the retry's 5 s pace has to actually elapse.
  it.live(
    "a create refused for the plan limit tries again while the quota frees",
    () =>
      Effect.gen(function* () {
        // Given: a destroy frees quota a moment after it returns, so the
        // first create can still land on a full-looking account
        const creates = yield* Ref.make(0);
        const { provider, calls } = yield* makeProvider({
          answers: {
            create: () =>
              Ref.updateAndGet(creates, (n) => n + 1).pipe(
                Effect.flatMap((n) =>
                  n === 1
                    ? Effect.fail(
                        new ProviderLimitError({
                          provider: "namespace",
                          limit:
                            "want 4 vCPU 7 GB RAM; used all of 6 vCPU 14 GB RAM",
                        }),
                      )
                    : Effect.succeed("abc123def4567"),
                ),
              ),
          },
        });
        // When
        const info = yield* provider.create(createOptions());
        // Then
        expect({ name: info.name, region: info.region }).toEqual({
          name: "abc123def4567",
          region: "us",
        });
        expect((yield* callLines(calls)).slice(0, 3)).toEqual([
          "create us",
          "create us",
          "wait us abc123def4567",
        ]);
      }).pipe(runtimeConfig(), Effect.provide(capturedProgress)),
  );

  it.effect(
    "list asks every known region and names each Sandbox with its region",
    () =>
      Effect.gen(function* () {
        // When: one Linux Sandbox in us and one in eu
        const { listed, calls } = yield* listOn({
          run: listRun,
          instances: [
            {
              id: "abc123def4567",
              labels: { "proofbox.os": "linux" },
              region: "us",
            },
            {
              id: "eu0000000000a",
              labels: { "proofbox.os": "linux" },
              region: "eu",
            },
          ],
        });
        // Then: each Sandbox's name and region
        expect(
          listed.infos.map((info) => ({
            name: info.name,
            region: info.region,
          })),
        ).toEqual([
          { name: "abc123def4567", region: "us" },
          { name: "eu0000000000a", region: "eu" },
        ]);
        expect(listed.unreached).toEqual([]);
        expect([...calls].sort()).toEqual([
          "list eu",
          "list eu",
          "list us",
          "list us",
        ]);
      }).pipe(
        runtimeConfig("us:abc123def4567", "eu:eu0000000000a"),
        Effect.provide(capturedProgress),
      ),
  );

  it.effect(
    "list keeps the regions that answer and names the one that did not",
    () =>
      Effect.gen(function* () {
        // When: eu cannot be reached
        const { listed } = yield* listOn({
          run: listRun,
          answers: {
            list: (region, labels) =>
              region === "eu"
                ? Effect.fail(
                    new ProviderUnavailableError({
                      provider: "namespace",
                      reason:
                        "Could not reach Namespace. Check your network and try again.",
                    }),
                  )
                : listInstances([
                    {
                      id: "abc123def4567",
                      labels: { "proofbox.os": "linux" },
                      region: "us",
                    },
                  ])(region, labels),
          },
        });
        // Then
        expect(
          listed.infos.map((info) => ({
            name: info.name,
            region: info.region,
          })),
        ).toEqual([{ name: "abc123def4567", region: "us" }]);
        expect(listed.unreached).toEqual([
          {
            where: "Namespace region eu",
            reason:
              "Could not reach Namespace. Check your network and try again.",
          },
        ]);
      }).pipe(
        runtimeConfig("us:abc123def4567"),
        Effect.provide(capturedProgress),
      ),
  );

  it.effect("list with every region down fails with the Namespace error", () =>
    Effect.gen(function* () {
      // When: neither region answers
      const error = yield* Effect.flip(
        listOn({
          run: listRun,
          answers: {
            list: () =>
              Effect.fail(
                new ProviderUnavailableError({
                  provider: "namespace",
                  reason:
                    "Could not reach Namespace. Check your network and try again.",
                }),
              ),
          },
        }),
      );
      // Then
      expect({
        tag: error._tag,
        message: error.message,
      }).toEqual({
        tag: "ProviderUnavailableError",
        message: "Could not reach Namespace. Check your network and try again.",
      });
    }).pipe(runtimeConfig(), Effect.provide(capturedProgress)),
  );

  it.effect("list with no Namespace login lists nothing", () =>
    Effect.gen(function* () {
      // When: the login itself is missing
      const { listed, calls } = yield* listOn({
        run: listRun,
        answers: {
          list: () =>
            Effect.fail(new NotLoggedInError({ provider: "namespace" })),
        },
      });
      // Then: no call but the list itself, which the login refused
      expect(listed).toEqual({ infos: [], unreached: [], unfinished: [] });
      expect(calls.every((line) => line.startsWith("list "))).toBe(true);
    }).pipe(runtimeConfig(), Effect.provide(capturedProgress)),
  );

  it.effect("list names a Linux host with no container as unfinished", () =>
    Effect.gen(function* () {
      // When: a Linux host whose Sandbox container was never made
      const { listed } = yield* listOn({
        run: () =>
          Effect.succeed({
            exitCode: 1,
            stdout: "",
            stderr: "Error: No such object: proofbox-lin000",
          }),
        instances: [UNFINISHED_LINUX],
      });
      // Then
      expect({ infos: listed.infos, unfinished: listed.unfinished }).toEqual({
        infos: [],
        unfinished: [
          {
            name: "lin000000000a",
            region: "us",
            os: "linux",
            createdAt: new Date("2026-10-01T07:49:00Z"),
          },
        ],
      });
    }).pipe(
      runtimeConfig("us:lin000000000a"),
      Effect.provide(capturedProgress),
    ),
  );

  it.effect("list drops a Linux host whose container stopped", () =>
    Effect.gen(function* () {
      // When: the container stopped itself at its Deadline
      const { listed } = yield* listOn({
        run: () =>
          Effect.succeed(
            done(`${JSON.stringify({ "proofbox.name": "lin000" })}|false\n0\n`),
          ),
        instances: [UNFINISHED_LINUX],
      });
      // Then
      expect({ infos: listed.infos, unfinished: listed.unfinished }).toEqual({
        infos: [],
        unfinished: [],
      });
    }).pipe(runtimeConfig(), Effect.provide(capturedProgress)),
  );

  it.effect("get on a Linux Sandbox gives its region and its Snapshot", () =>
    Effect.gen(function* () {
      // Given: a Linux Sandbox in us that started from a Snapshot
      const { provider } = yield* makeProvider({
        run: (commandLine) =>
          commandLine.includes("'docker' 'inspect'")
            ? Effect.succeed(
                done(
                  `${JSON.stringify({
                    "proofbox.name": "abc123",
                    "proofbox.os": "linux",
                    "proofbox.created-at": "2026-01-01T00:00:00Z",
                    "proofbox.idle-seconds": "300",
                    "proofbox.max-life-at": "2099-01-01T00:00:00Z",
                    "proofbox.snapshot": "5ea1f00d",
                  })}|true\n`,
                ),
              )
            : listRun(commandLine),
        instances: [
          {
            id: "abc123def4567",
            labels: { "proofbox.os": "linux" },
            region: "us",
          },
        ],
      });
      // When
      const info = yield* provider.get({ name: "abc123def4567", region: "us" });
      // Then
      expect({ region: info.region, snapshot: info.snapshot }).toEqual({
        region: "us",
        snapshot: "5ea1f00d",
      });
    }).pipe(
      runtimeConfig("us:abc123def4567"),
      Effect.provide(capturedProgress),
    ),
  );

  it.effect("list drops a Linux host whose Sandbox expired", () =>
    Effect.gen(function* () {
      // When: Docker removed the container at its Deadline; the host
      // still has the mark create left
      const { listed } = yield* listOn({
        run: (commandLine) =>
          Effect.succeed(
            commandLine.includes(".proofbox-made")
              ? done()
              : {
                  exitCode: 1,
                  stdout: "",
                  stderr: "Error: No such object: proofbox-lin000",
                },
          ),
        instances: [UNFINISHED_LINUX],
      });
      // Then
      expect({ infos: listed.infos, unfinished: listed.unfinished }).toEqual({
        infos: [],
        unfinished: [],
      });
    }).pipe(runtimeConfig(), Effect.provide(capturedProgress)),
  );
});

// A host a create started and never finished, as ListInstances lists it.
const UNFINISHED_LINUX = {
  id: "lin000000000a",
  labels: { "proofbox.os": "linux" },
  region: "us",
  createdAt: new Date("2026-10-01T07:49:00Z"),
};

const NS_ID = "ns:us:abc123def4567";

const stderrEvent = (text: string): ExecEvent => ({
  _tag: "Stderr",
  bytes: new TextEncoder().encode(text),
});

// A Linux Namespace Sandbox (idle 15m) with its Keeper in this process,
// on the real Docker client over a link that keeps each `run` line in
// `runs` and counts each `stream` in `streams`. A stream answers a command
// with the checks' start mark, a trailer, and exit 0, unless the test gives
// its own answer, which can read the API calls so far. Each API call lands
// in `calls`, an `extend` with its seconds, and each detached spawn in
// `spawned`. Each `extend` is also offered to `extended`, and each link
// command line to `ran`, for a test that waits for one.
const warmNamespace = (
  answer: (
    calls: Ref.Ref<ReadonlyArray<NamespaceCall>>,
    extended: Queue.Queue<number>,
  ) => Stream.Stream<ExecEvent, ProviderUnavailableError> = () =>
    Stream.fromIterable<ExecEvent>([
      stderrEvent(CHECKS_START),
      stderrEvent(checksTrailer(0, 0)),
      { _tag: "Exit", code: 0 },
    ]),
) =>
  Effect.gen(function* () {
    const runs = yield* Ref.make<ReadonlyArray<string>>([]);
    const streams = yield* Ref.make(0);
    const spawned = yield* Ref.make<ReadonlyArray<string>>([]);
    const extended = yield* Queue.unbounded<number>();
    const ran = yield* Queue.unbounded<string>();
    const { api, calls } = yield* fakeNamespaceApi({
      answers: {
        ...hostAnswers,
        extend: (_region, _instanceId, seconds) =>
          Queue.offer(extended, seconds),
      },
    });
    const openLink = () =>
      Effect.succeed<Link>({
        stream: () =>
          Stream.unwrap(
            Ref.update(streams, (n) => n + 1).pipe(
              Effect.as(answer(calls, extended)),
            ),
          ),
        run: (commandLine) =>
          Ref.update(runs, (all) => [...all, commandLine]).pipe(
            Effect.zipRight(Queue.offer(ran, commandLine)),
            Effect.as(
              commandLine.includes("/run/proofbox/deadline")
                ? done("900\n")
                : commandLine.includes("'docker' 'inspect'")
                  ? done(
                      `${JSON.stringify({
                        "proofbox.name": "abc123",
                        "proofbox.os": "linux",
                        "proofbox.created-at": "1970-01-01T00:00:00Z",
                        "proofbox.idle-seconds": "900",
                        "proofbox.max-life-at": "2099-01-01T00:00:00Z",
                      })}|true\n`,
                    )
                  : done(),
            ),
          ),
      });
    const provider = makeNamespaceProvider({
      executor: nodeExecutor,
      fs: nodeFs,
      api,
      login: Effect.succeed({
        token: Redacted.make("token"),
        region: Option.none(),
      }),
      openLink,
      forward: () => Effect.die("unused"),
      spawnDetached: (_provider, rel, args) =>
        Ref.update(spawned, (all) => [...all, `${rel} ${args.join(" ")}`]),
      hosts: {
        linux: makeLinuxHost({
          api,
          fs: nodeFs,
          dockerFor: (link) =>
            makeDockerClient(nodeExecutor, linkDockerHost(link)),
        }),
        macos: unusedHost("macos"),
      },
    });
    // The Max-life cap the host push reads, as create writes it.
    const paths = yield* sandboxPaths;
    yield* nodeFs.writeFileString(paths.maxLife, "4102444800\n");
    const layers = yield* startKeeper(NS_ID, provider);
    yield* Ref.set(runs, []);
    yield* Ref.set(streams, 0);
    yield* Queue.takeAll(ran);
    return { runs, streams, spawned, calls, extended, ran, layers };
  });

// Waits for the next 900 s Deadline push; the Keeper's own 120 s host
// pushes may land before it.
const deadlinePushed = (extended: Queue.Queue<number>) =>
  Effect.repeat(Queue.take(extended), { until: (seconds) => seconds === 900 });

describe("Namespace Provider through the Keeper", () => {
  it.scoped("a warm exec through the Keeper makes one call over the link", () =>
    Effect.gen(function* () {
      // Given
      const ns = yield* warmNamespace();
      // When
      const code = yield* execInSandbox(NS_ID, ["true"]).pipe(
        Effect.zipRight(Effect.flatMap(CliOutput, (output) => output.exitCode)),
        Effect.provide(ns.layers),
      );
      // Then
      expect(code).toBe(0);
      // The count is the behavior: one remote call per warm command is the
      // decision of docs/adr/0015-keeper-does-command-checks.md.
      expect({
        run: (yield* Ref.get(ns.runs)).length,
        stream: yield* Ref.get(ns.streams),
      }).toEqual({ run: 0, stream: 1 });
      expect(yield* Ref.get(ns.spawned)).toEqual([]);
      yield* deadlinePushed(ns.extended);
      expect(yield* callLines(ns.calls)).toContain(
        "extend us abc123def4567 900",
      );
    }).pipe(runtimeConfig("us:abc123def4567")),
  );

  it.scoped(
    "a command through the Keeper pushes the host's life once before and once after it",
    () =>
      Effect.gen(function* () {
        // Given: the command ends only once the push before it has landed;
        // a newer push cancels one that has not
        const pushes = (calls: Ref.Ref<ReadonlyArray<NamespaceCall>>) =>
          Effect.map(callLines(calls), (all) =>
            all.filter((line) => line === "extend us abc123def4567 900"),
          );
        const ns = yield* warmNamespace((_calls, extended) =>
          Stream.concat(
            Stream.execute(deadlinePushed(extended)),
            Stream.fromIterable<ExecEvent>([
              stderrEvent(CHECKS_START),
              stderrEvent(checksTrailer(0, 0)),
              { _tag: "Exit", code: 0 },
            ]),
          ),
        );
        // When
        yield* execInSandbox(NS_ID, ["true"]).pipe(Effect.provide(ns.layers));
        yield* deadlinePushed(ns.extended);
        // Then
        expect(yield* pushes(ns.calls)).toEqual([
          "extend us abc123def4567 900",
          "extend us abc123def4567 900",
        ]);
      }).pipe(runtimeConfig("us:abc123def4567")),
  );

  it.scoped(
    "the Keeper's connect opens its link before it waits, and reads after",
    () =>
      Effect.gen(function* () {
        // Given: a link, a wait, and a container read that each log
        const log = yield* Ref.make<ReadonlyArray<string>>([]);
        const note = (step: string) => Ref.update(log, (all) => [...all, step]);
        const host = yield* dockerRun({
          inspect: () =>
            note("inspect").pipe(
              Effect.as(
                done(
                  `${JSON.stringify({
                    "proofbox.name": "abc123",
                    "proofbox.os": "linux",
                    "proofbox.created-at": "1970-01-01T00:00:00Z",
                    "proofbox.idle-seconds": "900",
                    "proofbox.max-life-at": "2099-01-01T00:00:00Z",
                  })}|true\n`,
                ),
              ),
            ),
        });
        const { provider } = yield* makeProvider({
          openLink: () =>
            note("open").pipe(
              Effect.as<Link>({
                stream: () => Stream.empty,
                run: host.run,
              }),
            ),
        });
        const ready = note("ready");
        // When
        yield* provider
          .connect({ name: "abc123def4567", region: "us" }, ready)
          .pipe(Effect.provide(NodeContext.layer));
        // Then
        expect(yield* Ref.get(log)).toEqual(["open", "ready", "inspect"]);
      }).pipe(runtimeConfig("us:abc123def4567")),
  );

  it.scoped("the Keeper and its gone-watch start no extend-main", () =>
    Effect.gen(function* () {
      // Given
      const ns = yield* warmNamespace();
      yield* execInSandbox(NS_ID, ["true"]).pipe(Effect.provide(ns.layers));
      const before = (yield* Ref.get(ns.runs)).length;
      yield* Queue.takeAll(ns.ran);
      // When
      yield* TestClock.adjust(Duration.seconds(2));
      yield* Queue.take(ns.ran).pipe(
        Effect.repeat({ until: (line) => line.includes("'docker' 'inspect'") }),
      );
      // Then
      expect(yield* Ref.get(ns.spawned)).toEqual([]);
      expect((yield* Ref.get(ns.runs)).slice(before).join("\n")).toContain(
        "'docker' 'inspect'",
      );
    }).pipe(runtimeConfig("us:abc123def4567")),
  );

  it.scoped("a link that drops mid-command ends with the link message", () =>
    Effect.gen(function* () {
      // Given
      const ns = yield* warmNamespace(() =>
        Stream.fail(
          new ProviderUnavailableError({
            provider: "namespace",
            reason:
              "lost the link to the Namespace host: the ssh link dropped mid-command",
          }),
        ),
      );
      // When
      const error = yield* execInSandbox(NS_ID, ["true"]).pipe(
        Effect.provide(ns.layers),
        Effect.flip,
      );
      // Then
      expect(error.message).toBe(
        "Provider namespace failed: lost the link to the Namespace host: the ssh link dropped mid-command",
      );
    }).pipe(runtimeConfig("us:abc123def4567")),
  );

  it.scoped(
    "a failed Deadline write ends the command with the write's error",
    () =>
      Effect.gen(function* () {
        // Given
        const ns = yield* warmNamespace(() =>
          Stream.fromIterable<ExecEvent>([
            stderrEvent(CHECKS_START),
            stderrEvent(pushFailedTrailer("mv: Read-only file system")),
            { _tag: "Exit", code: 1 },
          ]),
        );
        // When
        const error = yield* execInSandbox(NS_ID, ["true"]).pipe(
          Effect.provide(ns.layers),
          Effect.flip,
        );
        // Then
        expect(error.message).toBe(
          "Provider namespace failed: could not write the Deadline: mv: Read-only file system",
        );
      }).pipe(runtimeConfig("us:abc123def4567")),
  );
});
