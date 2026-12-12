import { createHash } from "node:crypto";
// biome-ignore lint/style/noRestrictedImports: FileSystem has no Dirent readdir, and stat would follow links.
import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { FileSystem } from "@effect/platform";
import { Effect } from "effect";
import { packagePath } from "../entry.ts";
import { causeText, ProviderError, platformReason } from "../errors.ts";
import { Progress } from "../progress.ts";
import { LINUX_TOOL_BUNDLE } from "../tool-bundle.ts";
import type { DockerClient } from "./docker-client.ts";

const BASE_IMAGE_DIR = packagePath("images/linux/");

export const baseImageVersion = Effect.fn("baseImage.baseImageVersion")(
  function* (dir: string, bundle: ReadonlyArray<unknown>) {
    const fs = yield* FileSystem.FileSystem;
    const entries = yield* Effect.tryPromise({
      try: () => readdir(dir, { recursive: true, withFileTypes: true }),
      catch: (cause) =>
        new ProviderError({
          provider: "docker",
          reason: causeText(cause),
        }),
    });
    const files = entries
      .filter((entry) => entry.isFile())
      .map((entry) =>
        relative(dir, join(entry.parentPath, entry.name)).replaceAll("\\", "/"),
      )
      .sort();
    const hash = createHash("sha256");
    for (const path of files) {
      hash.update(`${path}\0`);
      hash.update(
        yield* fs.readFile(join(dir, path)).pipe(
          Effect.mapError(
            (error) =>
              new ProviderError({
                provider: "docker",
                reason: platformReason(error),
              }),
          ),
        ),
      );
      hash.update("\0");
    }
    hash.update(JSON.stringify(bundle));
    return hash.digest("hex").slice(0, 12);
  },
);

const baseImageTag = (version: string) => `proofbox-base-linux:${version}`;

// The Base image's version and local tag, read from the image files and the
// Linux Tool bundle.
export const baseImage = Effect.fn("baseImage.baseImage")(function* () {
  const version = yield* baseImageVersion(BASE_IMAGE_DIR, LINUX_TOOL_BUNDLE);
  return { version, tag: baseImageTag(version) };
});

export interface ToolBundleFile {
  readonly name: string;
  readonly path: string;
  readonly url: string;
  readonly sha256: string;
}

const toolBundleForArch = Effect.fn("baseImage.toolBundleForArch")(function* (
  arch: string,
) {
  if (arch !== "amd64" && arch !== "arm64") {
    return yield* new ProviderError({
      provider: "docker",
      reason: `no Tool bundle for ${arch}`,
    });
  }
  return LINUX_TOOL_BUNDLE.map((file) => ({
    name: file.name,
    path: file.path,
    url: file.linux[arch].url,
    sha256: file.linux[arch].sha256,
  }));
});

const toolBundleArgs = (
  files: ReadonlyArray<ToolBundleFile>,
): Readonly<Record<string, string>> =>
  Object.fromEntries(
    files.flatMap((file) => [
      [`${file.name.toUpperCase()}_URL`, file.url],
      [`${file.name.toUpperCase()}_SHA256`, file.sha256],
    ]),
  );

// The Base image on the client's Docker, built or pulled when it lacks it,
// under `tag` or the tag `baseImage` gives. Gives the version, the tag, and
// the Tool bundle for the daemon's arch, whether or not it built.
export const ensureBaseImage = Effect.fn("baseImage.ensureBaseImage")(
  function* <E>(
    client: DockerClient<E>,
    options: {
      readonly tag?: string | undefined;
      readonly registry: boolean;
    },
  ) {
    // Prove the daemon answers before anything is made — and before the
    // progress line prints, so a dead daemon reports only the error.
    const arch = yield* client.serverArch;
    const bundle = yield* toolBundleForArch(arch);
    const base = yield* baseImage();
    const { version } = base;
    const tag = options.tag ?? base.tag;
    const made = { version, tag, bundle };
    if (yield* client.imageExists(tag)) {
      return made;
    }
    const progress = yield* Progress;
    if (options.registry) {
      const pulled = yield* progress
        .step("pulling the Base image", client.pull(tag))
        .pipe(
          Effect.catchTag("ProviderError", (error) =>
            progress
              .warn(
                `could not pull the Base image (${causeText(error)}); building it`,
              )
              .pipe(Effect.as("failed" as const)),
          ),
        );
      if (pulled === "pulled") {
        return made;
      }
    }
    yield* progress.step(
      "building the Base image",
      client.build({
        dir: BASE_IMAGE_DIR,
        tag,
        buildArgs: { BASE_VERSION: version, ...toolBundleArgs(bundle) },
      }),
    );
    if (options.registry) {
      yield* client.push(tag);
    }
    return made;
  },
);
