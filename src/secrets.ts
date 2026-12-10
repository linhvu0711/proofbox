import { FileSystem, type Error as PlatformError } from "@effect/platform";
import { Effect, Redacted, Schema } from "effect";
import { withDeadlinePush } from "./deadline.ts";
import {
  isSystemError,
  localFailure,
  platformReason,
  SecretsFileLineError,
  SecretsFileUnreadableError,
  SecretsSendFailedError,
} from "./errors.ts";
import { Progress } from "./progress.ts";
import { Providers } from "./provider.ts";
import { sandboxFiles, writeSandboxFile } from "./sandbox-file.ts";
import { resolveSandboxId } from "./sandbox-id.ts";
import { shellJoin } from "./shell.ts";

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const SecretName = Schema.String.pipe(Schema.pattern(NAME));

const Secret = Schema.Struct({
  name: SecretName,
  value: Schema.RedactedFromSelf(Schema.String),
});
type Secret = typeof Secret.Type;

export const parseEnvLines = Effect.fn("secrets.parseEnvLines")(function* (
  path: string,
  text: string,
) {
  const secrets: Array<Secret> = [];
  let lineNumber = 0;
  for (const raw of text.split("\n")) {
    lineNumber += 1;
    let line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.trim() === "" || line.trimStart().startsWith("#")) {
      continue;
    }
    if (line.startsWith("export ")) {
      line = line.slice("export".length).trimStart();
    }
    const at = line.indexOf("=");
    const name = line.slice(0, at).trim();
    if (at === -1 || !Schema.is(SecretName)(name)) {
      return yield* new SecretsFileLineError({ path, line: lineNumber });
    }
    const rawValue = line.slice(at + 1);
    const trimmed = rawValue.trimStart();
    const quote = trimmed.at(0);
    const quoted = quote === '"' || quote === "'";
    const close = quoted ? trimmed.indexOf(quote, 1) : -1;
    let value: string;
    if (quoted && close === -1) {
      // A value that opens a quote must close it on the same line.
      return yield* new SecretsFileLineError({ path, line: lineNumber });
    } else if (close !== -1) {
      // A quoted value keeps its `#`; after the closing quote only a
      // comment may follow (Docker Compose's rule).
      if (!/^\s*(?:#.*)?$/.test(trimmed.slice(close + 1))) {
        return yield* new SecretsFileLineError({ path, line: lineNumber });
      }
      value = trimmed.slice(1, close);
    } else {
      // An unquoted value ends at a space or tab followed by `#`.
      const cut = rawValue.search(/[ \t]#/);
      value = (cut === -1 ? rawValue : rawValue.slice(0, cut)).trim();
    }
    const secret: Secret = { name, value: Redacted.make(value) };
    const existing = secrets.findIndex((known) => known.name === name);
    if (existing === -1) {
      secrets.push(secret);
    } else {
      secrets[existing] = secret;
    }
  }
  return secrets;
});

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
  return yield* parseEnvLines(path, text);
});

// A file `sh` loads with `.`: one quoted `export NAME='value'` line each.
export const envBody = (entries: ReadonlyArray<Secret>): string =>
  entries
    .map(
      (entry) =>
        `export ${entry.name}=${shellJoin([Redacted.value(entry.value)])}\n`,
    )
    .join("");

// The names in a file envBody wrote, in file order. It reads only that
// shape: a file a user wrote goes through parseEnvLines.
export const envBodyNames = (text: string): ReadonlyArray<string> =>
  text.split("\n").flatMap((line) => {
    const name = /^export ([^=]*)=/.exec(line)?.[1];
    return name !== undefined && NAME.test(name) ? [name] : [];
  });

export const sendSecrets = Effect.fn("secrets.sendSecrets")(function* (
  rawId: string,
  secrets: ReadonlyArray<Secret>,
) {
  const providers = yield* Providers;
  const id = yield* resolveSandboxId(rawId, providers);
  const provider = id.provider;
  const info = yield* provider.get(id);
  const progress = yield* Progress;
  const body = envBody(secrets);
  yield* progress.step(
    `sending ${secrets.length} ${secrets.length === 1 ? "Secret" : "Secrets"}`,
    withDeadlinePush(
      provider,
      id,
      info,
    )(
      Effect.gen(function* () {
        const code = yield* writeSandboxFile(
          rawId,
          sandboxFiles(provider, id.name, info.os).secrets,
          new TextEncoder().encode(body),
          { executable: false },
        );
        if (code !== 0) {
          return yield* new SecretsSendFailedError({ id: rawId, code });
        }
      }),
    ),
  );
});
