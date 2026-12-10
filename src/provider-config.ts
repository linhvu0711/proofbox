import { join } from "node:path";
import { Config, Effect, ParseResult, Schema } from "effect";
import { BadConfigError, notJson } from "./errors.ts";
import { readOptionalFile } from "./optional-file.ts";
import type { Os } from "./provider.ts";

const ConfigFile = Schema.Struct({
  linux: Schema.optional(Schema.String),
  macos: Schema.optional(Schema.String),
});

export const DEFAULT_PROVIDER = "namespace";

const providerReason = (os: Os) => `"${os}" must be a Provider name`;

// Why the config file is bad, in the words the file had before it went
// through one Schema: a value that is not an object is not JSON, the first
// unknown key is named, and an array reads as a bad Provider name.
const configReason = (error: ParseResult.ParseError, os: Os) => {
  if (notJson(error)) {
    return "not JSON";
  }
  const inner =
    error.issue._tag === "Transformation" ? error.issue.issue : error.issue;
  if (inner._tag === "Type" && !Array.isArray(inner.actual)) {
    return "not JSON";
  }
  const unknown = ParseResult.ArrayFormatter.formatErrorSync(error).find(
    (issue) => issue._tag === "Unexpected",
  );
  return unknown === undefined
    ? providerReason(os)
    : `unknown key "${String(unknown.path[0])}"`;
};

// The config file maps each OS to a Provider name; no file means namespace.
export const providerForOs = Effect.fn("providerConfig.providerForOs")(
  function* (os: Os) {
    const home = yield* Config.string("HOME");
    const path = join(home, ".config", "proofbox", "config");
    const bad = (reason: string) => new BadConfigError({ path, reason });
    // Only a missing file means no config; anything unreadable is a bad one.
    const text = yield* readOptionalFile(path).pipe(
      Effect.mapError(() => bad("could not be read")),
    );
    if (text === undefined) {
      return DEFAULT_PROVIDER;
    }
    const parsed = yield* Schema.decodeUnknown(Schema.parseJson(ConfigFile), {
      onExcessProperty: "error",
      errors: "all",
    })(text).pipe(Effect.mapError((error) => bad(configReason(error, os))));
    return parsed[os] ?? DEFAULT_PROVIDER;
  },
);
