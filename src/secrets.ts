import { FileSystem, type Error as PlatformError } from "@effect/platform";
import { Effect } from "effect";
import { type EnvEntry, envBody, parseEnvLines } from "./env-file.ts";
import {
  isSystemError,
  localFailure,
  platformReason,
  SecretsFileLineError,
  SecretsFileUnreadableError,
  SecretsSendFailedError,
} from "./errors.ts";
import type { HeldSandbox } from "./held-sandbox.ts";
import { Progress } from "./progress.ts";
import { writeSandboxFile } from "./sandbox-file.ts";

const secretsFileError =
  (path: string) => (error: PlatformError.PlatformError) => {
    if (isSystemError(error, "NotFound")) {
      return new SecretsFileUnreadableError({ path, reason: "not found" });
    }
    if (isSystemError(error, "PermissionDenied")) {
      return new SecretsFileUnreadableError({
        path,
        reason: "is not readable",
      });
    }
    return localFailure(platformReason(error));
  };

export const readSecretsFile = Effect.fn("secrets.readSecretsFile")(function* (
  path: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const onError = secretsFileError(path);
  const info = yield* fs
    .stat(path)
    .pipe(Effect.mapError((error) => onError(error)));
  if (info.type === "Directory") {
    return yield* new SecretsFileUnreadableError({
      path,
      reason: "is a folder",
    });
  }
  const text = yield* fs
    .readFileString(path)
    .pipe(Effect.mapError((error) => onError(error)));
  if ((info.mode & 0o077) !== 0) {
    const progress = yield* Progress;
    yield* progress.warn(
      `Secrets file ${path} is mode ${(info.mode & 0o777).toString(8)}, so other users can read it; run chmod 600 ${path}`,
    );
  }
  return yield* parseEnvLines(text).pipe(
    Effect.catchTag("EnvLineError", (error) =>
      Effect.fail(new SecretsFileLineError({ path, line: error.line })),
    ),
  );
});

export const sendSecrets = Effect.fn("secrets.sendSecrets")(function* (
  held: HeldSandbox,
  secrets: ReadonlyArray<EnvEntry>,
) {
  const progress = yield* Progress;
  const body = envBody(secrets);
  yield* progress.step(
    `sending ${secrets.length} ${secrets.length === 1 ? "Secret" : "Secrets"}`,
    writeSandboxFile(
      held.id,
      held.files.secrets,
      new TextEncoder().encode(body),
      { executable: false },
    ).pipe(
      Effect.catchTag("SandboxFileError", (error) =>
        Effect.fail(
          new SecretsSendFailedError({ id: held.id, code: error.code }),
        ),
      ),
    ),
  );
});
