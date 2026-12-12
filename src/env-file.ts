import { Effect, Redacted, Schema } from "effect";
import { EnvLineError, SetupEnvClashError } from "./errors.ts";
import { shellJoin } from "./shell.ts";

// The NAME=value env files: the line format a user writes, the quoted copy
// proofbox writes, and the rule that a Secret never hides a Setup env value
// (ADR 0023).
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const EnvName = Schema.String.pipe(Schema.pattern(NAME));

const EnvEntry = Schema.Struct({
  name: EnvName,
  value: Schema.RedactedFromSelf(Schema.String),
});
export type EnvEntry = typeof EnvEntry.Type;

export const parseEnvLines = Effect.fn("envFile.parseEnvLines")(function* (
  text: string,
) {
  const entries: Array<EnvEntry> = [];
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
    if (at === -1 || !Schema.is(EnvName)(name)) {
      return yield* new EnvLineError({ line: lineNumber });
    }
    const rawValue = line.slice(at + 1);
    const trimmed = rawValue.trimStart();
    const quote = trimmed.at(0);
    const quoted = quote === '"' || quote === "'";
    const close = quoted ? trimmed.indexOf(quote, 1) : -1;
    let value: string;
    if (quoted && close === -1) {
      // A value that opens a quote must close it on the same line.
      return yield* new EnvLineError({ line: lineNumber });
    } else if (close !== -1) {
      // A quoted value keeps its `#`; after the closing quote only a
      // comment may follow (Docker Compose's rule).
      if (!/^\s*(?:#.*)?$/.test(trimmed.slice(close + 1))) {
        return yield* new EnvLineError({ line: lineNumber });
      }
      value = trimmed.slice(1, close);
    } else {
      // An unquoted value ends at a space or tab followed by `#`.
      const cut = rawValue.search(/[ \t]#/);
      value = (cut === -1 ? rawValue : rawValue.slice(0, cut)).trim();
    }
    const entry: EnvEntry = { name, value: Redacted.make(value) };
    const existing = entries.findIndex((known) => known.name === name);
    if (existing === -1) {
      entries.push(entry);
    } else {
      entries[existing] = entry;
    }
  }
  return entries;
});

// A file `sh` loads with `.`: one quoted `export NAME='value'` line each.
export const envBody = (entries: ReadonlyArray<EnvEntry>): string =>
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

// A Secret must not hide a Setup env value (ADR 0023).
export const checkEnvClash = Effect.fn("envFile.checkEnvClash")(
  function* (options: {
    readonly setupEnv: ReadonlyArray<string>;
    readonly secrets: ReadonlyArray<EnvEntry>;
    readonly secretsPath: string;
  }) {
    const clash = options.secrets.find((secret) =>
      options.setupEnv.includes(secret.name),
    );
    if (clash !== undefined) {
      return yield* new SetupEnvClashError({
        name: clash.name,
        path: options.secretsPath,
      });
    }
  },
);
