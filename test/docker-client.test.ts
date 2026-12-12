import { join } from "node:path";
import { Command, CommandExecutor, FileSystem } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Chunk, Effect, Stream } from "effect";
import { describe, expect } from "vitest";
import {
  ContainerGoneError,
  type DockerClient,
  type DockerExecResult,
  type DockerHost,
  makeDockerClient,
  NameTakenError,
} from "../src/docker/docker-client.ts";
import { ProviderUnavailableError } from "../src/errors.ts";
import { linkDockerHost } from "../src/namespace/link-docker.ts";
import { scopedTempDir } from "./support/cli.ts";
import { nodeExecutor } from "./support/executor.ts";
import {
  type FakeSsh,
  inSandbox,
  openKeeperLink,
  tempSshMaster,
} from "./support/fake-ssh.ts";

// A docker client over a Keeper link whose master dropped after its first
// run, on `fake`'s ssh.
const droppedLinkDocker = Effect.fn("dockerClient.droppedLinkDocker")(
  function* (dir: string, fake: FakeSsh) {
    const { link } = yield* openKeeperLink(fake, [
      { id: "abc123def4567", labels: {} },
    ]);
    yield* link.run("true");
    yield* (yield* FileSystem.FileSystem).remove(join(dir, "alive"));
    return makeDockerClient(
      yield* CommandExecutor.CommandExecutor,
      linkDockerHost(link),
    );
  },
);

// A host that answers every text call with `result`, and keeps the argv
// of each call in `argvs`.
const answeringHost = (
  result: DockerExecResult,
  argvs: Array<ReadonlyArray<string>> = [],
): DockerHost => ({
  provider: "namespace",
  run: (argv) =>
    Effect.sync(() => {
      argvs.push(argv);
      return result;
    }),
  stream: () => Stream.die("not used"),
  unavailable: new ProviderUnavailableError({
    provider: "namespace",
    reason: "not used",
  }),
});

// A build of `folder` that fails, with whether it failed at the pack: a
// ProviderError that names tar.
const packFails = Effect.fn("dockerClientTest.packFails")(function* (
  docker: DockerClient,
  folder: string,
) {
  const error = yield* Effect.flip(
    docker.build({ dir: folder, tag: "proofbox-test:1", buildArgs: {} }),
  );
  return {
    _tag: error._tag,
    packs:
      error._tag === "ProviderError" &&
      error.reason.startsWith(
        `could not pack the build folder ${folder}: tar exited`,
      ),
  };
});

describe("Docker client over a Namespace link", () => {
  it.live(
    "a docker exec over a dropped Keeper link opens a new master first",
    () => {
      return inSandbox(() =>
        Effect.gen(function* () {
          const { dir, fake } = yield* tempSshMaster();
          // Given: a Keeper link whose master dropped after its first run
          const docker = yield* droppedLinkDocker(dir, fake);
          // When
          const events = yield* Stream.runCollect(
            docker.execStream("proofbox-abc123", ["true"], undefined, "root"),
          );
          // Then
          expect({
            masterStarts: yield* fake.masterStarts,
            events: Chunk.toReadonlyArray(events).map((event) =>
              event._tag === "Exit"
                ? { _tag: event._tag, code: event.code }
                : {
                    _tag: event._tag,
                    text: new TextDecoder().decode(event.bytes),
                  },
            ),
          }).toEqual({
            masterStarts: 2,
            events: [
              { _tag: "Stdout", text: "ok\n" },
              { _tag: "Exit", code: 0 },
            ],
          });
        }),
      );
    },
  );

  it.live("a build over a dropped Keeper link opens a new master first", () =>
    inSandbox(() =>
      Effect.gen(function* () {
        const folder = yield* scopedTempDir("proofbox-build-");
        yield* (yield* FileSystem.FileSystem).writeFileString(
          join(folder, "Dockerfile"),
          "FROM scratch\n",
        );
        const { dir, fake } = yield* tempSshMaster();
        // Given: a Keeper link whose master dropped after its first run
        const docker = yield* droppedLinkDocker(dir, fake);
        // When
        yield* docker.build({
          dir: folder,
          tag: "proofbox-test:1",
          buildArgs: {},
        });
        // Then
        expect(yield* fake.masterStarts).toBe(2);
      }),
    ),
  );
});

describe("Docker client build", () => {
  // A host that reads the whole build input, then answers exit 0. It keeps
  // the byte count it read in `received`.
  const readingHost = (received: { bytes: number }): DockerHost => ({
    provider: "docker",
    run: () => Effect.die("not used"),
    stream: (_argv, options) =>
      Stream.unwrap(
        Effect.as(
          options?.stdin === undefined
            ? Effect.void
            : Stream.runForEach(options.stdin, (chunk) =>
                Effect.sync(() => {
                  received.bytes += chunk.length;
                }),
              ),
          Stream.make({ _tag: "Exit" as const, code: 0 }),
        ),
      ),
    unavailable: new ProviderUnavailableError({
      provider: "docker",
      reason: "not used",
    }),
  });

  it.scopedLive("a build with TAPE set sends the folder to Docker", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const parent = yield* scopedTempDir("proofbox-build-");
      const folder = join(parent, "context");
      yield* fs.makeDirectory(folder);
      yield* fs.writeFileString(join(folder, "Dockerfile"), "FROM scratch\n");
      const archive = join(parent, "work.tar");
      yield* fs.writeFileString(archive, "keep");
      const received = { bytes: 0 };
      // Given: every command the client starts has TAPE set to an archive
      const executor = yield* CommandExecutor.CommandExecutor;
      const docker = makeDockerClient(
        CommandExecutor.makeExecutor((command) =>
          executor.start(Command.env(command, { TAPE: archive })),
        ),
        readingHost(received),
      );
      // When
      yield* docker.build({
        dir: folder,
        tag: "proofbox-test:1",
        buildArgs: {},
      });
      // Then
      expect({
        sent: received.bytes > 0,
        archive: yield* fs.readFileString(archive),
      }).toEqual({ sent: true, archive: "keep" });
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  // #274: root reads a mode 000 folder, so tar writes no errors there.
  it.scopedLive.skipIf(process.getuid?.() === 0)(
    "a build whose folder tar writes many errors reports the tar",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const parent = yield* scopedTempDir("proofbox-build-");
        const folder = join(parent, "context");
        yield* fs.makeDirectory(folder);
        // Each unreadable folder is one tar error line; 3000 lines are more
        // than a pipe holds. They are readable again before the temp folder
        // goes.
        const locked = Array.from({ length: 3000 }, (_, index) =>
          join(folder, String(index).padStart(200, "d")),
        );
        yield* Effect.acquireRelease(
          Effect.forEach(
            locked,
            (path) =>
              Effect.zipRight(fs.makeDirectory(path), fs.chmod(path, 0o000)),
            { discard: true },
          ),
          () =>
            Effect.forEach(locked, (path) => fs.chmod(path, 0o700), {
              discard: true,
            }).pipe(Effect.orDie),
        );
        // Given
        const docker = makeDockerClient(
          yield* CommandExecutor.CommandExecutor,
          readingHost({ bytes: 0 }),
        );
        // When
        const failed = yield* packFails(docker, folder);
        // Then
        expect(failed).toEqual({ _tag: "ProviderError", packs: true });
      }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scopedLive("a build whose folder tar fails reports the tar", () =>
    Effect.flatMap(scopedTempDir("proofbox-build-"), (parent) => {
      const folder = join(parent, "missing");
      const host = readingHost({ bytes: 0 });
      return Effect.gen(function* () {
        // Given
        const docker = makeDockerClient(
          yield* CommandExecutor.CommandExecutor,
          host,
        );
        // When
        const failed = yield* packFails(docker, folder);
        // Then
        expect(failed).toEqual({ _tag: "ProviderError", packs: true });
      }).pipe(Effect.provide(NodeContext.layer));
    }),
  );
});

describe("Docker client pull", () => {
  const Tag = "nscr.io/tenant_x/proofbox-snapshot-linux:22d0cf15eb8e";

  it.live("a pull of a tag the registry holds answers pulled", () =>
    Effect.gen(function* () {
      // Given: Docker pulls the tag
      const argvs: Array<ReadonlyArray<string>> = [];
      const docker = makeDockerClient(
        yield* CommandExecutor.CommandExecutor,
        answeringHost({ exitCode: 0, stdout: "", stderr: "" }, argvs),
      );
      // When
      const answer = yield* docker.pull(Tag);
      // Then
      expect({ answer, argvs }).toEqual({
        answer: "pulled",
        argvs: [["pull", Tag]],
      });
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  for (const { name, stderr } of [
    {
      name: "a pull of a tag the registry lacks answers missing",
      stderr: "Error response from daemon: manifest unknown\n",
    },
    {
      name: "a pull of a tag that is not found answers missing",
      stderr: `Error response from daemon: ${Tag}: not found\n`,
    },
  ]) {
    it.live(name, () =>
      Effect.gen(function* () {
        // Given: the registry has no such tag
        const docker = makeDockerClient(
          yield* CommandExecutor.CommandExecutor,
          answeringHost({
            exitCode: 1,
            stdout: "",
            stderr,
          }),
        );
        // When
        const answer = yield* docker.pull(Tag);
        // Then
        expect(answer).toBe("missing");
      }).pipe(Effect.provide(NodeContext.layer)),
    );
  }

  it.live(
    "a pull that fails for another reason fails with the docker error",
    () =>
      Effect.gen(function* () {
        // Given: the registry does not answer, after one layer line
        const docker = makeDockerClient(
          yield* CommandExecutor.CommandExecutor,
          answeringHost({
            exitCode: 1,
            stdout: "22d0cf15eb8e: Pulling fs layer\n",
            stderr: "dial tcp: i/o timeout\n",
          }),
        );
        // When
        const error = yield* Effect.flip(docker.pull(Tag));
        // Then
        expect({ _tag: error._tag, message: error.message }).toEqual({
          _tag: "ProviderError",
          message:
            "Provider namespace failed: docker pull failed: dial tcp: i/o timeout",
        });
      }).pipe(Effect.provide(NodeContext.layer)),
  );
});

describe("Docker client registry digests", () => {
  const Tag = "nscr.io/tenant_x/proofbox-base-linux:0123456789ab";

  // The Base tag's digests as `docker buildx imagetools inspect` prints
  // them: the index and its 2 children.
  const BaseIndex = JSON.stringify({
    digest: "sha256:ba5e",
    manifests: [{ digest: "sha256:cd34" }, { digest: "sha256:ef56" }],
  });

  it.live("registry digests list the index and each child manifest", () =>
    Effect.gen(function* () {
      // Given: the registry holds the index and its 2 children
      const argvs: Array<ReadonlyArray<string>> = [];
      const docker = makeDockerClient(
        yield* CommandExecutor.CommandExecutor,
        answeringHost({ exitCode: 0, stdout: BaseIndex, stderr: "" }, argvs),
      );
      // When
      const digests = yield* docker.registryDigests(Tag);
      // Then
      expect({ digests, argvs }).toEqual({
        digests: ["sha256:ba5e", "sha256:cd34", "sha256:ef56"],
        argvs: [
          [
            "buildx",
            "imagetools",
            "inspect",
            "--format",
            "{{json .Manifest}}",
            Tag,
          ],
        ],
      });
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.live("registry digests answer missing for a tag the registry lacks", () =>
    Effect.gen(function* () {
      // Given: the registry says the tag is not found
      const docker = makeDockerClient(
        yield* CommandExecutor.CommandExecutor,
        answeringHost({
          exitCode: 1,
          stdout: "",
          stderr: `ERROR: ${Tag}: not found\n`,
        }),
      );
      // When
      const digests = yield* docker.registryDigests(Tag);
      // Then
      expect(digests).toBe("missing");
    }).pipe(Effect.provide(NodeContext.layer)),
  );
});

describe("Docker client answers", () => {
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
    "an exec in a container Docker no longer has fails as gone ($why)",
    ({ stderr }) =>
      Effect.gen(function* () {
        // Given: Docker no longer has the container running
        const docker = makeDockerClient(
          nodeExecutor,
          answeringHost({ exitCode: 1, stdout: "", stderr }),
        );
        // When
        const error = yield* Effect.flip(
          docker.execText("proofbox-abc123", "root", [
            "cat",
            "/run/proofbox/deadline",
          ]),
        );
        // Then
        expect(error).toEqual(
          new ContainerGoneError({ container: "proofbox-abc123" }),
        );
      }),
  );

  it.effect("an exec whose command fails hands back its exit code", () =>
    Effect.gen(function* () {
      // Given: the container runs, and the command in it fails
      const docker = makeDockerClient(
        nodeExecutor,
        answeringHost({
          exitCode: 1,
          stdout: "",
          stderr: "cat: /run/proofbox/deadline: No such file or directory\n",
        }),
      );
      // When
      const result = yield* docker.execText("proofbox-abc123", "root", [
        "cat",
        "/run/proofbox/deadline",
      ]);
      // Then
      expect(result).toEqual({
        exitCode: 1,
        stdout: "",
        stderr: "cat: /run/proofbox/deadline: No such file or directory\n",
      });
    }),
  );

  it.effect(
    "a docker run whose container name is taken fails as name taken",
    () =>
      Effect.gen(function* () {
        // Given: another container holds the name
        const docker = makeDockerClient(
          nodeExecutor,
          answeringHost({
            exitCode: 125,
            stdout: "",
            stderr:
              'docker: Error response from daemon: Conflict. The container name "/proofbox-abc123" is already in use by container "7f3c9a1b2d4e". You have to remove (or rename) that container to be able to reuse that name.\n',
          }),
        );
        // When
        const error = yield* Effect.flip(
          docker.run(["--name", "proofbox-abc123", "proofbox-base-linux:test"]),
        );
        // Then
        expect(error).toEqual(
          new NameTakenError({
            reason:
              'docker: Error response from daemon: Conflict. The container name "/proofbox-abc123" is already in use by container "7f3c9a1b2d4e". You have to remove (or rename) that container to be able to reuse that name.',
          }),
        );
      }),
  );

  it.effect(
    "a docker run that fails for another reason fails with the docker error",
    () =>
      Effect.gen(function* () {
        // Given: Docker refuses the image name
        const docker = makeDockerClient(
          nodeExecutor,
          answeringHost({
            exitCode: 125,
            stdout: "",
            stderr: "docker: invalid reference format.\n",
          }),
        );
        // When
        const error = yield* Effect.flip(
          docker.run(["--name", "proofbox-abc123", "proofbox-base-linux:test"]),
        );
        // Then
        expect({ _tag: error._tag, message: error.message }).toEqual({
          _tag: "ProviderError",
          message:
            "Provider namespace failed: docker run failed: docker: invalid reference format.",
        });
      }),
  );
});
