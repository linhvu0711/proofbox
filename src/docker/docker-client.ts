import { Command, CommandExecutor } from "@effect/platform";
import type { PlatformError } from "@effect/platform/Error";
import { Data, Effect, Option, Schema, Stream } from "effect";
import {
  captureCommand,
  collectEvents,
  commandEvents,
} from "../command-events.ts";
import {
  causeText,
  isSystemError,
  jsonReason,
  type LinkDroppedError,
  ProviderError,
  ProviderUnavailableError,
  type SandboxGoneError,
} from "../errors.ts";
import type { ExecEvent, ExecOptions } from "../provider.ts";

export interface DockerExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface DockerInspection {
  readonly labels: unknown;
  readonly running: boolean;
}

export type DockerError = ProviderError | ProviderUnavailableError;

// Docker no longer has the container, or it stopped. The Docker Sandbox
// turns it into SandboxGoneError, so it never reaches the Caller.
export class ContainerGoneError extends Data.TaggedError("ContainerGoneError")<{
  readonly container: string;
}> {}

// Another container holds the name. Create tries another name, or names the
// clash in its message, so it never reaches the Caller.
export class NameTakenError extends Data.TaggedError("NameTakenError")<{
  readonly reason: string;
}> {}

// Where docker commands run: this machine, or a host over a link. `E` is
// what the host itself can fail a text call with.
export interface DockerHost<E = never> {
  // The Provider its errors name.
  readonly provider: string;
  readonly run: (
    argv: ReadonlyArray<string>,
  ) => Effect.Effect<DockerExecResult, DockerError | E>;
  readonly stream: (
    argv: ReadonlyArray<string>,
    options?: ExecOptions,
  ) => Stream.Stream<
    ExecEvent,
    DockerError | SandboxGoneError | LinkDroppedError
  >;
  // What a call fails with when Docker does not answer.
  readonly unavailable: ProviderUnavailableError;
}

export interface DockerClient<E = never> {
  readonly serverArch: Effect.Effect<string, DockerError | E>;
  readonly imageExists: (
    tag: string,
  ) => Effect.Effect<boolean, DockerError | E>;
  readonly pull: (
    tag: string,
  ) => Effect.Effect<"pulled" | "missing", DockerError | E>;
  readonly push: (tag: string) => Effect.Effect<void, DockerError | E>;
  readonly commit: (
    container: string,
    tag: string,
  ) => Effect.Effect<void, DockerError | E>;
  // The image's first repo digest, as `<registry>/<repo>@sha256:<digest>`.
  readonly repoDigest: (tag: string) => Effect.Effect<string, DockerError | E>;
  // Every digest the registry holds for the tag, without a pull: the index
  // first, then each child manifest.
  readonly registryDigests: (
    tag: string,
  ) => Effect.Effect<ReadonlyArray<string> | "missing", DockerError | E>;
  readonly build: (image: {
    readonly dir: string;
    readonly tag: string;
    readonly buildArgs: Readonly<Record<string, string>>;
  }) => Effect.Effect<void, DockerError | E>;
  readonly run: (
    args: ReadonlyArray<string>,
  ) => Effect.Effect<void, DockerError | NameTakenError | E>;
  readonly execText: (
    container: string,
    user: string,
    argv: ReadonlyArray<string>,
  ) => Effect.Effect<DockerExecResult, DockerError | ContainerGoneError | E>;
  // `user` is `app` unless a caller drops to it itself.
  readonly execStream: (
    container: string,
    argv: ReadonlyArray<string>,
    options?: ExecOptions,
    user?: "app" | "root",
  ) => Stream.Stream<
    ExecEvent,
    DockerError | SandboxGoneError | LinkDroppedError
  >;
  readonly inspect: (
    container: string,
  ) => Effect.Effect<Option.Option<DockerInspection>, DockerError | E>;
  readonly listNames: Effect.Effect<ReadonlyArray<string>, DockerError | E>;
  readonly remove: (container: string) => Effect.Effect<void, DockerError | E>;
}

const DOCKER_DOWN = [
  "Cannot connect to the Docker daemon",
  "failed to connect to the docker API",
];

const tail = (text: string, lines: number) =>
  text.trim().split("\n").slice(-lines).join("\n");

const isDown = (result: { readonly stdout: string; readonly stderr: string }) =>
  DOCKER_DOWN.some(
    (hint) => result.stderr.includes(hint) || result.stdout.includes(hint),
  );

const Manifest = Schema.Struct({
  digest: Schema.String,
  manifests: Schema.optional(
    Schema.Array(Schema.Struct({ digest: Schema.String })),
  ),
});

// The registry holds no such tag.
const isMissing = (result: { readonly stderr: string }) => {
  const stderr = result.stderr.toLowerCase();
  return stderr.includes("manifest unknown") || stderr.includes("not found");
};

const GONE = /no such container|no such object|is not running/i;

// Docker's own words for a container that is not there or has stopped.
export const containerGone = (stderr: string) => GONE.test(stderr);

// The `docker` on this machine.
export const localDockerHost = (
  executor: CommandExecutor.CommandExecutor,
): DockerHost => {
  const unavailable = new ProviderUnavailableError({
    provider: "docker",
    reason: "Docker is not running; start Docker and try again",
  });
  const fail = (reason: string) =>
    new ProviderError({ provider: "docker", reason });
  // A missing `docker` binary is a spawn ENOENT (SystemError "NotFound"); a
  // stopped daemon answers every call with DOCKER_DOWN.
  const spawnError = (error: PlatformError) =>
    isSystemError(error, "NotFound") ? unavailable : fail(causeText(error));
  return {
    provider: "docker",
    run: Effect.fn("DockerHost.run")((argv: ReadonlyArray<string>) =>
      captureCommand(Command.make("docker", ...argv)).pipe(
        Effect.provideService(CommandExecutor.CommandExecutor, executor),
        Effect.mapError((error) => spawnError(error)),
      ),
    ),
    stream: (argv, options) =>
      commandEvents<DockerError>(
        executor,
        Command.make("docker", ...argv),
        options,
        { spawn: spawnError, fail },
      ),
    unavailable,
  };
};

export const makeDockerClient = <E = never>(
  executor: CommandExecutor.CommandExecutor,
  host: DockerHost<E>,
): DockerClient<E> => {
  const unavailable = () => host.unavailable;
  const fail = (reason: string) =>
    new ProviderError({ provider: host.provider, reason });

  const refuse = (what: string, result: DockerExecResult) =>
    isDown(result)
      ? Effect.fail(unavailable())
      : Effect.fail(
          fail(`${what}: ${tail(result.stderr + result.stdout, 20)}`),
        );

  const capture = host.run;

  // The build folder as a tar on this machine. A tar that fails still ends
  // its stdout cleanly, so its exit code is checked here.
  const packed = (dir: string): Stream.Stream<Uint8Array, ProviderError> =>
    Stream.unwrapScoped(
      Effect.gen(function* () {
        const process = yield* Command.start(
          Command.make("tar", "-C", dir, "-c", "-f", "-", "."),
        ).pipe(
          Effect.provideService(CommandExecutor.CommandExecutor, executor),
          Effect.mapError((error) => fail(causeText(error))),
        );
        const exited = Stream.fromEffect(process.exitCode).pipe(
          Stream.mapError((error) => fail(causeText(error))),
          Stream.flatMap((code) =>
            code === 0
              ? Stream.empty
              : Stream.fail(
                  fail(
                    `could not pack the build folder ${dir}: tar exited ${code}`,
                  ),
                ),
          ),
        );
        // tar blocks once its stderr pipe is full, so stderr is read too.
        const drained = process.stderr.pipe(
          Stream.mapError((error) => fail(causeText(error))),
          Stream.drain,
        );
        return Stream.concat(
          Stream.merge(
            process.stdout.pipe(
              Stream.mapError((error) => fail(causeText(error))),
            ),
            drained,
          ),
          exited,
        );
      }),
    );

  const serverArch = Effect.gen(function* () {
    const result = yield* capture(["version", "--format", "{{.Server.Arch}}"]);
    if (result.exitCode !== 0) {
      return yield* refuse("docker version failed", result);
    }
    return result.stdout.trim();
  });

  const imageExists = Effect.fn("DockerClient.imageExists")(function* (
    tag: string,
  ) {
    const result = yield* capture(["image", "inspect", tag]);
    if (result.exitCode === 0) {
      return true;
    }
    if (isDown(result)) {
      return yield* unavailable();
    }
    return false;
  });

  const pull = Effect.fn("DockerClient.pull")(function* (tag: string) {
    const result = yield* capture(["pull", tag]);
    if (result.exitCode === 0) {
      return "pulled" as const;
    }
    if (isDown(result)) {
      return yield* unavailable();
    }
    if (isMissing(result)) {
      return "missing" as const;
    }
    // stdout holds only the layer progress.
    return yield* fail(`docker pull failed: ${tail(result.stderr, 20)}`);
  });

  const push = Effect.fn("DockerClient.push")(function* (tag: string) {
    const result = yield* capture(["push", tag]);
    if (result.exitCode !== 0) {
      if (isDown(result)) {
        return yield* unavailable();
      }
      // stdout holds only the layer progress.
      return yield* fail(`docker push failed: ${tail(result.stderr, 20)}`);
    }
  });

  const commit = Effect.fn("DockerClient.commit")(function* (
    container: string,
    tag: string,
  ) {
    const result = yield* capture([
      "commit",
      // No pause: a paused container fails every `docker exec`, and the
      // Keeper reads that as a broken Sandbox and closes the link the
      // commit runs on.
      "--pause=false",
      container,
      tag,
    ]);
    if (result.exitCode !== 0) {
      if (isDown(result)) {
        return yield* unavailable();
      }
      return yield* fail(`docker commit failed: ${tail(result.stderr, 20)}`);
    }
  });

  const repoDigest = Effect.fn("DockerClient.repoDigest")(function* (
    tag: string,
  ) {
    const result = yield* capture([
      "image",
      "inspect",
      "--format",
      "{{index .RepoDigests 0}}",
      tag,
    ]);
    if (result.exitCode !== 0) {
      return yield* refuse("docker image inspect failed", result);
    }
    return result.stdout.trim();
  });

  const registryDigests = Effect.fn("DockerClient.registryDigests")(function* (
    tag: string,
  ) {
    const result = yield* capture([
      "buildx",
      "imagetools",
      "inspect",
      "--format",
      "{{json .Manifest}}",
      tag,
    ]);
    if (result.exitCode !== 0) {
      if (isDown(result)) {
        return yield* unavailable();
      }
      if (isMissing(result)) {
        return "missing" as const;
      }
      return yield* refuse("docker buildx imagetools inspect failed", result);
    }
    const manifest = yield* Schema.decodeUnknown(Schema.parseJson(Manifest))(
      result.stdout,
    ).pipe(
      Effect.mapError(() => fail(`could not read the image digests of ${tag}`)),
    );
    return [
      manifest.digest,
      ...(manifest.manifests ?? []).map((child) => child.digest),
    ];
  });

  const build = Effect.fn("DockerClient.build")(function* (image: {
    readonly dir: string;
    readonly tag: string;
    readonly buildArgs: Readonly<Record<string, string>>;
  }) {
    const args = ["build", "--progress=plain", "-t", image.tag];
    for (const [key, value] of Object.entries(image.buildArgs)) {
      args.push("--build-arg", `${key}=${value}`);
    }
    const result = yield* collectEvents(
      host.stream([...args, "-"], { stdin: packed(image.dir) }),
    ).pipe(
      Effect.catchTag("LinkDroppedError", (error) =>
        Effect.fail(
          new ProviderUnavailableError({
            provider: host.provider,
            reason: error.reason,
          }),
        ),
      ),
      Effect.catchTag("SandboxGoneError", (error) =>
        Effect.fail(fail(causeText(error))),
      ),
    );
    if (result.exitCode !== 0) {
      return yield* refuse("docker build failed", result);
    }
  });

  const run = Effect.fn("DockerClient.run")(function* (
    args: ReadonlyArray<string>,
  ) {
    const result = yield* capture(["run", "-d", ...args]);
    if (result.exitCode === 0) {
      return;
    }
    if (
      result.stderr.includes("is already in use") ||
      result.stderr.includes("Conflict")
    ) {
      return yield* new NameTakenError({ reason: result.stderr.trim() });
    }
    return yield* fail(`docker run failed: ${result.stderr.trim()}`);
  });

  const execText = Effect.fn("DockerClient.execText")(function* (
    container: string,
    user: string,
    argv: ReadonlyArray<string>,
  ) {
    const result = yield* capture(["exec", "-u", user, container, ...argv]);
    if (result.exitCode !== 0 && containerGone(result.stderr)) {
      return yield* new ContainerGoneError({ container });
    }
    return result;
  });

  const execStream = (
    container: string,
    argv: ReadonlyArray<string>,
    options?: ExecOptions,
    user: "app" | "root" = "app",
  ): Stream.Stream<
    ExecEvent,
    DockerError | SandboxGoneError | LinkDroppedError
  > => {
    const dockerExec = [
      "exec",
      ...(options?.stdin === undefined ? [] : ["-i"]),
      "-u",
      user,
      "-w",
      "/home/app",
      container,
      ...argv,
    ];
    return host.stream(dockerExec, options);
  };

  const inspect = Effect.fn("DockerClient.inspect")(function* (
    container: string,
  ) {
    const result = yield* capture([
      "inspect",
      container,
      "--format",
      "{{json .Config.Labels}}|{{.State.Running}}",
    ]);
    if (result.exitCode !== 0) {
      if (isDown(result)) {
        return yield* unavailable();
      }
      if (result.stderr.toLowerCase().includes("no such object")) {
        return Option.none();
      }
      return yield* refuse("docker inspect failed", result);
    }
    const text = result.stdout.trim();
    const separator = text.lastIndexOf("|");
    if (separator === -1) {
      return yield* fail(`bad docker inspect output: ${text}`);
    }
    const labels = yield* Schema.decodeUnknown(
      Schema.parseJson(Schema.Unknown),
    )(text.slice(0, separator)).pipe(
      Effect.mapError((error) => fail(jsonReason(error))),
    );
    return Option.some({
      labels,
      running: text.slice(separator + 1) === "true",
    });
  });

  const listNames = Effect.gen(function* () {
    const result = yield* capture([
      "ps",
      "--filter",
      "label=proofbox.name",
      "--format",
      '{{.Label "proofbox.name"}}',
    ]);
    if (result.exitCode !== 0) {
      return yield* refuse("docker ps failed", result);
    }
    return result.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  });

  const remove = Effect.fn("DockerClient.remove")(function* (
    container: string,
  ) {
    const result = yield* capture(["rm", "-f", container]);
    if (result.exitCode !== 0) {
      return yield* refuse("docker rm failed", result);
    }
  });

  return {
    serverArch,
    imageExists,
    pull,
    push,
    commit,
    repoDigest,
    registryDigests,
    build,
    run,
    execText,
    execStream,
    inspect,
    listNames,
    remove,
  };
};
