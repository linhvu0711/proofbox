import { FileSystem } from "@effect/platform";
import {
  Clock,
  Data,
  Duration,
  Effect,
  Option,
  Schedule,
  Schema,
} from "effect";
import {
  deadlineSeconds,
  firstDeadline,
  nextDeadline,
  secondsLeft,
} from "../deadline.ts";
import {
  ProviderError,
  SandboxGoneError,
  ToolBundleHashError,
} from "../errors.ts";
import { Progress } from "../progress.ts";
import type { Os, Provider, SandboxRef } from "../provider.ts";
import { MadeSandboxName, makeSandboxName } from "../sandbox-id.ts";
import {
  encodeLabels,
  labelsOwnedBy,
  type ProviderBrand,
} from "../sandbox-labels.ts";
import type { Size } from "../size.ts";
import { ensureBaseImage, type ToolBundleFile } from "./base-image.ts";
import type { DockerClient } from "./docker-client.ts";
import { dockerSandbox, LINUX_CHECKS } from "./docker-sandbox.ts";

const DOCKER_BRAND: ProviderBrand = {
  provider: "docker",
  id: (name) => `docker:${name}`,
};

const now = Effect.map(Clock.currentTimeMillis, (millis) => new Date(millis));

const failFor = (brand: ProviderBrand) => (reason: string) =>
  new ProviderError({ provider: brand.provider, reason });

const readOrGone = Effect.fn("dockerProvider.readOrGone")(function* <E>(
  client: DockerClient<E>,
  brand: ProviderBrand,
  name: string,
) {
  const found = yield* dockerSandbox(client, brand, name).read;
  if (Option.isNone(found)) {
    return yield* new SandboxGoneError({ id: brand.id(name) });
  }
  return found.value;
});

// Tells the retry in waitForDesktop to check again; never reaches the
// Caller.
// Tells the name retry in createWork to try another name; never reaches
// the Caller.
class NameClashError extends Data.TaggedError("NameClashError") {}

class DesktopNotUpError extends Data.TaggedError("DesktopNotUpError") {}

const waitForDesktop = Effect.fn("dockerProvider.waitForDesktop")(function* <E>(
  client: DockerClient<E>,
  brand: ProviderBrand,
  container: string,
) {
  yield* client
    .execText(container, "app", ["xdpyinfo", "-display", ":99"])
    .pipe(
      Effect.filterOrFail(
        (result) => result.exitCode === 0,
        () => new DesktopNotUpError(),
      ),
      Effect.retry({
        schedule: Schedule.spaced(Duration.millis(200)).pipe(
          Schedule.upTo(Duration.seconds(30)),
        ),
        while: (error) => error instanceof DesktopNotUpError,
      }),
      Effect.catchTag("DesktopNotUpError", () =>
        failFor(brand)("desktop did not start in 30 s"),
      ),
    );
});

export interface DockerSandboxOptions<E> {
  readonly client: DockerClient<E>;
  readonly fs: FileSystem.FileSystem;
  readonly brand: ProviderBrand;
  readonly imageTag?: string | undefined;
  // The Fingerprint of the Snapshot `imageTag` holds.
  readonly snapshot?: string | undefined;
  readonly runArgs?: ReadonlyArray<string>;
  readonly registry?: boolean;
  readonly memoryReserveGb?: number;
}

// A fixed `name` gets one try; a host made before the Sandbox passes its
// own `maxLifeAt`, else the Max life counts from the container's start.
export interface DockerSandboxRequest {
  readonly os: Os;
  readonly idle: Duration.Duration;
  readonly maxLife: Duration.Duration;
  readonly size?: Size | undefined;
  readonly name?: string | undefined;
  readonly maxLifeAt?: Date | undefined;
}

const createWork = Effect.fn("dockerProvider.createWork")(function* <E>(
  options: DockerSandboxOptions<E>,
  req: DockerSandboxRequest,
  image: {
    readonly version: string;
    readonly tag: string;
    readonly bundle: ReadonlyArray<ToolBundleFile>;
  },
) {
  const { client, brand } = options;
  const fail = failFor(brand);
  const size = req.size;
  const { version, tag, bundle } = image;
  const createdAt = yield* now;
  const maxLifeAt =
    req.maxLifeAt ??
    new Date(createdAt.getTime() + Duration.toMillis(req.maxLife));
  const first = firstDeadline({
    now: createdAt,
    idle: req.idle,
    maxLifeAt,
  });
  const tryName = Effect.gen(function* () {
    const candidate = req.name ?? makeSandboxName();
    const sandbox = dockerSandbox(client, brand, candidate);
    const labels = yield* encodeLabels(brand, {
      name: candidate,
      os: req.os,
      createdAt,
      idleSeconds: Duration.toSeconds(req.idle),
      maxLifeAt,
      base: version,
      ...(options.snapshot === undefined ? {} : { snapshot: options.snapshot }),
      ...(size === undefined ? {} : { size }),
    });
    const result = yield* client.run([
      "--rm",
      "--init",
      "--name",
      sandbox.container,
      "--hostname",
      sandbox.container,
      "--shm-size",
      "512m",
      "--tmpfs",
      "/run/proofbox/secrets:mode=0700,uid=1000,gid=1000,size=1m",
      ...Object.entries(labels).flatMap(([key, value]) => [
        "--label",
        `${key}=${value}`,
      ]),
      ...(size === undefined
        ? []
        : [
            "--cpus",
            String(size.cpu),
            "--memory",
            `${size.ramGb - (options.memoryReserveGb ?? 0)}g`,
            "--memory-swap",
            `${size.ramGb - (options.memoryReserveGb ?? 0)}g`,
          ]),
      "--env",
      `PROOFBOX_DEADLINE=${deadlineSeconds(first)}`,
      "--env",
      `PROOFBOX_MAX_LIFE_AT=${deadlineSeconds(maxLifeAt)}`,
      ...(options.runArgs ?? []),
      tag,
    ]);
    if (result.exitCode === 0) {
      return { name: candidate, sandbox };
    }
    if (
      req.name === undefined &&
      (result.stderr.includes("is already in use") ||
        result.stderr.includes("Conflict"))
    ) {
      return yield* new NameClashError();
    }
    return yield* fail(`docker run failed: ${result.stderr.trim()}`);
  });
  const { name, sandbox } = yield* tryName.pipe(
    Effect.retry({
      while: (error) => error instanceof NameClashError,
      times: req.name === undefined ? 4 : 0,
    }),
    Effect.catchTag("NameClashError", () =>
      fail("could not make a Sandbox name after 5 tries"),
    ),
  );
  const container = sandbox.container;
  const sandboxId = brand.id(name);
  return yield* Effect.gen(function* () {
    yield* waitForDesktop(client, brand, container);
    // The image could have been rebuilt or tampered with since the build;
    // re-check every Tool bundle hash inside the container.
    for (const file of bundle) {
      const sum = yield* client.execText(container, "root", [
        "sha256sum",
        file.path,
      ]);
      if (
        sum.exitCode !== 0 ||
        sum.stdout.trim().split(/\s+/)[0] !== file.sha256
      ) {
        return yield* new ToolBundleHashError({
          file: file.path,
          sandboxId,
          tag,
        });
      }
    }
    const finished = yield* now;
    yield* sandbox.writeDeadline(
      secondsLeft(
        nextDeadline({ now: finished, idle: req.idle, maxLifeAt }),
        finished.getTime(),
      ),
    );
    return yield* readOrGone(client, brand, name);
  }).pipe(
    Effect.catchTag("SandboxGoneError", () =>
      Effect.fail(fail("the container died during Sandbox creation")),
    ),
    Effect.onError(() => Effect.ignore(client.remove(container))),
  );
});

// Makes one Sandbox container: the Base image first when the host lacks it.
export const createDockerSandbox = Effect.fn(
  "dockerProvider.createDockerSandbox",
)(function* <E>(options: DockerSandboxOptions<E>, req: DockerSandboxRequest) {
  const image = yield* ensureBaseImage(options.client, {
    tag: options.imageTag,
    registry: options.registry === true,
  }).pipe(Effect.provideService(FileSystem.FileSystem, options.fs));
  const progress = yield* Progress;
  return yield* progress.step(
    "creating docker Sandbox",
    createWork(options, req, image),
  );
});

export const makeDockerProvider = (options: {
  readonly client: DockerClient;
  readonly fs: FileSystem.FileSystem;
  readonly imageTag?: string;
}): Provider => {
  const client = options.client;
  const brand = DOCKER_BRAND;
  const fail = failFor(brand);
  const gone = (name: string) => new SandboxGoneError({ id: brand.id(name) });

  const get = Effect.fn("DockerProvider.get")(function* (sandbox: SandboxRef) {
    const name = sandbox.name;
    if (!Schema.is(MadeSandboxName)(name)) {
      return yield* gone(name);
    }
    return yield* readOrGone(client, brand, name);
  });

  const extendTo = Effect.fn("DockerProvider.extendTo")(function* (
    name: string,
    deadline: Date,
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* dockerSandbox(client, brand, name).writeDeadline(
      secondsLeft(deadline, now),
    );
  });

  const extend = Effect.fn("DockerProvider.extend")(
    (sandbox: SandboxRef, deadline: Date) =>
      Effect.zipRight(get(sandbox), extendTo(sandbox.name, deadline)),
  );

  const list = Effect.gen(function* () {
    const names = yield* client.listNames;
    const infos = yield* Effect.forEach(
      names,
      (name) =>
        get({ name, region: undefined }).pipe(
          Effect.catchTag("SandboxGoneError", () => Effect.succeed(undefined)),
        ),
      { discard: false },
    );
    return {
      infos: infos.filter((info) => info !== undefined),
      unreached: [],
      unfinished: [],
    };
  }).pipe(
    // proofbox list must work where Docker does not run (a Mac caller).
    Effect.catchTag("ProviderUnavailableError", () =>
      Effect.succeed({ infos: [], unreached: [], unfinished: [] }),
    ),
  );

  const del = Effect.fn("DockerProvider.del")(function* (sandbox: SandboxRef) {
    const name = sandbox.name;
    const container = dockerSandbox(client, brand, name).container;
    const found = yield* client.inspect(container);
    if (Option.isNone(found)) {
      return "gone" as const;
    }
    if (!labelsOwnedBy(found.value.labels, name)) {
      return "gone" as const;
    }
    yield* client.remove(container);
    return "deleted" as const;
  });

  const create = Effect.fn("DockerProvider.create")(
    (req: Parameters<Provider["create"]>[0]) =>
      createDockerSandbox(
        { client, fs: options.fs, imageTag: options.imageTag, brand },
        req,
      ),
  );

  const connect = Effect.fn("DockerProvider.connect")(function* (
    sandbox: SandboxRef,
    ready?: Effect.Effect<void, ProviderError>,
  ) {
    if (ready !== undefined) {
      yield* ready;
    }
    const info = yield* get(sandbox);
    return {
      info,
      get: get(sandbox),
      extend: (deadline: Date) => extendTo(sandbox.name, deadline),
      transport: {
        shell: LINUX_CHECKS,
        call: dockerSandbox(client, brand, sandbox.name).call,
        gone: () => gone(sandbox.name),
        fail: (reason: string) => fail(reason),
      },
    };
  });

  return {
    name: "docker",
    idPrefix: "docker",
    login: { _tag: "None" },
    loginFiles: [],
    offers: {
      linux: {
        sizes: "any",
        features: new Set(["desktop", "recording", "secrets"]),
      },
    },
    create,
    get,
    list,
    delete: del,
    extend,
    sandboxFolders: () => ({
      state: "/var/lib/proofbox",
      secrets: "/run/proofbox/secrets",
    }),
    connect,
  };
};
