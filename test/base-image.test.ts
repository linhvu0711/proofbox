import { join } from "node:path";
import { FileSystem } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { it } from "@effect/vitest";
import {
  Chunk,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Ref,
  Stream,
  TestClock,
} from "effect";
import { describe, expect } from "vitest";
import {
  baseImage,
  baseImageVersion,
  ensureBaseImage,
} from "../src/docker/base-image.ts";
import {
  type DockerClient,
  type DockerError,
  type DockerHost,
  makeDockerClient,
} from "../src/docker/docker-client.ts";
import { ProviderError, ProviderUnavailableError } from "../src/errors.ts";
import { Progress } from "../src/progress.ts";
import { LINUX_TOOL_BUNDLE } from "../src/tool-bundle.ts";
import { scopedTempDir } from "./support/cli.ts";
import { unusedDockerClient } from "./support/docker-clients.ts";
import { nodeExecutor } from "./support/executor.ts";
import { CapturedOutput, testOutput } from "./support/output.ts";

const stubClient = (
  imageExists: boolean,
  build: Effect.Effect<void, DockerError>,
): DockerClient => ({
  ...unusedDockerClient,
  serverArch: Effect.succeed("amd64"),
  imageExists: () => Effect.succeed(imageExists),
  pull: () => Effect.succeed("missing" as const),
  push: () => Effect.void,
  build: () => build,
});

describe("Base image", () => {
  it.scoped("baseImageVersion hashes the image files and the Tool bundle", () =>
    Effect.gen(function* () {
      // Given: an image dir, and the same dir with one file changed
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* scopedTempDir("proofbox-image-");
      yield* fs.writeFileString(join(dir, "Dockerfile"), "FROM scratch\n");
      yield* fs.writeFileString(join(dir, "init.sh"), "#!/bin/sh\n");
      // When
      const first = yield* baseImageVersion(dir, []);
      yield* fs.writeFileString(join(dir, "Dockerfile"), "FROM debian\n");
      const second = yield* baseImageVersion(dir, []);
      // Then
      expect(first).toBe("8c858f0d6b7a");
      expect(second).toBe("dda6097aecf9");
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.scoped("macOS tools leave the Linux Base image version unchanged", () =>
    Effect.gen(function* () {
      // Given: an image dir, and the ffmpeg entry as it was before macOS
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* scopedTempDir("proofbox-image-");
      yield* fs.writeFileString(join(dir, "Dockerfile"), "FROM scratch\n");
      const linuxOnly = [
        {
          name: "ffmpeg",
          path: "/opt/proofbox/tools/ffmpeg",
          linux: {
            amd64: {
              url: "https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-09-30-13-08/ffmpeg-n9.0.2-17-g2a571b6068-linux64-gpl-9.0.tar.xz",
              sha256:
                "0d709a0bed1a43f24cd2c420878c63afea4580671b6949ad19ed124572f3bc3d",
            },
            arm64: {
              url: "https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-09-30-13-08/ffmpeg-n9.0.2-17-g2a571b6068-linuxarm64-gpl-9.0.tar.xz",
              sha256:
                "0b0b5ac30495b4e07ce1321b8d58200f901f57782884a8b6b264c7528c2c9e77",
            },
          },
        },
      ];
      // When
      const now = yield* baseImageVersion(dir, LINUX_TOOL_BUNDLE);
      const before = yield* baseImageVersion(dir, linuxOnly);
      // Then
      expect(now).toBe(before);
    }).pipe(Effect.provide(NodeContext.layer)),
  );

  it.effect("a slow Base image build prints progress on stderr", () =>
    Effect.gen(function* () {
      // Given: no cached image and a build that takes 40 seconds
      const building = yield* Deferred.make<void>();
      const fiber = yield* Effect.fork(
        ensureBaseImage(
          stubClient(
            false,
            Deferred.succeed(building, undefined).pipe(
              Effect.zipRight(Effect.sleep(Duration.seconds(40))),
            ),
          ),
          { tag: "proofbox-base-linux:test", registry: false },
        ),
      );
      // The build starts only after the Base image files are read.
      yield* Deferred.await(building);
      // When
      yield* TestClock.adjust(Duration.seconds(40));
      yield* Fiber.join(fiber);
      // Then
      const output = yield* CapturedOutput;
      const err = Chunk.join(yield* Ref.get(output.err), "");
      expect(err).toBe(
        "proofbox: building the Base image\nproofbox: still building the Base image (15 s)\nproofbox: still building the Base image (30 s)\n",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeContext.layer,
          testOutput,
          Progress.Default.pipe(Layer.provide(testOutput)),
        ),
      ),
    ),
  );

  it.effect("a slow Base image pull prints progress on stderr", () =>
    Effect.gen(function* () {
      // Given: no cached image and a registry pull that takes 20 seconds
      const pulling = yield* Deferred.make<void>();
      const client: DockerClient = {
        ...stubClient(false, Effect.void),
        pull: () =>
          Deferred.succeed(pulling, undefined).pipe(
            Effect.zipRight(Effect.sleep(Duration.seconds(20))),
            Effect.as("pulled" as const),
          ),
      };
      const fiber = yield* Effect.fork(
        ensureBaseImage(client, {
          tag: "proofbox-base-linux:test",
          registry: true,
        }),
      );
      // The pull starts only after the Base image files are read.
      yield* Deferred.await(pulling);
      // When
      yield* TestClock.adjust(Duration.seconds(20));
      yield* Fiber.join(fiber);
      // Then
      const output = yield* CapturedOutput;
      const err = Chunk.join(yield* Ref.get(output.err), "");
      expect(err).toBe(
        "proofbox: pulling the Base image\nproofbox: still pulling the Base image (15 s)\n",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeContext.layer,
          testOutput,
          Progress.Default.pipe(Layer.provide(testOutput)),
        ),
      ),
    ),
  );

  it.effect("a failed Base image pull from the registry warns and builds", () =>
    Effect.gen(function* () {
      // Given: no cached image, and a registry pull that fails
      const builds = yield* Ref.make(0);
      const client: DockerClient = {
        ...stubClient(
          false,
          Ref.update(builds, (count) => count + 1),
        ),
        pull: () =>
          Effect.fail(
            new ProviderError({
              provider: "namespace",
              reason: "docker pull failed: dial tcp: i/o timeout",
            }),
          ),
      };
      // When
      yield* ensureBaseImage(client, {
        tag: "proofbox-base-linux:test",
        registry: true,
      });
      // Then
      const output = yield* CapturedOutput;
      const err = Chunk.join(yield* Ref.get(output.err), "");
      expect({ err, builds: yield* Ref.get(builds) }).toEqual({
        err: "proofbox: pulling the Base image\nproofbox: could not pull the Base image (Provider namespace failed: docker pull failed: dial tcp: i/o timeout); building it\nproofbox: building the Base image\n",
        builds: 1,
      });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeContext.layer,
          testOutput,
          Progress.Default.pipe(Layer.provide(testOutput)),
        ),
      ),
    ),
  );

  it.effect("a Base image that exists is not built again", () =>
    Effect.gen(function* () {
      // Given: the image tag already exists
      const client = stubClient(true, Effect.die("should not build"));
      // When
      yield* ensureBaseImage(client, {
        tag: "proofbox-base-linux:test",
        registry: false,
      });
      // Then: nothing printed
      const output = yield* CapturedOutput;
      const err = Chunk.join(yield* Ref.get(output.err), "");
      expect(err).toBe("");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeContext.layer,
          testOutput,
          Progress.Default.pipe(Layer.provide(testOutput)),
        ),
      ),
    ),
  );

  it.scopedLive(
    "a Base image with no tag builds the tag baseImage gives, from the Linux Tool bundle",
    () =>
      Effect.gen(function* () {
        // Given: an amd64 Docker with no Base image, whose builds read their
        // whole input and keep their argv
        const builds = yield* Ref.make<ReadonlyArray<ReadonlyArray<string>>>(
          [],
        );
        const host: DockerHost = {
          provider: "docker",
          run: (argv) =>
            Effect.succeed(
              argv[0] === "version"
                ? { exitCode: 0, stdout: "amd64\n", stderr: "" }
                : {
                    exitCode: 1,
                    stdout: "",
                    stderr:
                      "Error response from daemon: No such image: proofbox-base-linux:x\n",
                  },
            ),
          stream: (argv, options) =>
            Stream.unwrap(
              Ref.update(builds, (all) => [...all, argv]).pipe(
                Effect.zipRight(
                  options?.stdin === undefined
                    ? Effect.void
                    : Stream.runDrain(options.stdin),
                ),
                Effect.as(Stream.make({ _tag: "Exit" as const, code: 0 })),
              ),
            ),
          unavailable: new ProviderUnavailableError({
            provider: "docker",
            reason: "not used",
          }),
        };
        const client = makeDockerClient(nodeExecutor, host);
        // When
        yield* ensureBaseImage(client, { registry: false });
        // Then
        const [build = []] = yield* Ref.get(builds);
        expect({
          start: build.slice(0, 4),
          ffmpeg: build.includes(
            "FFMPEG_URL=https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-09-30-13-08/ffmpeg-n9.0.2-17-g2a571b6068-linux64-gpl-9.0.tar.xz",
          ),
        }).toEqual({
          start: ["build", "--progress=plain", "-t", (yield* baseImage()).tag],
          ffmpeg: true,
        });
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeContext.layer,
            testOutput,
            Progress.Default.pipe(Layer.provide(testOutput)),
          ),
        ),
      ),
  );
});
