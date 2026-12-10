import { randomInt } from "node:crypto";
import { Effect, ParseResult, Schema } from "effect";
import {
  BadSandboxIdError,
  NoRegionError,
  UnknownProviderError,
  UnknownRegionError,
} from "./errors.ts";
import type { Provider, ProviderEntry, SandboxRef } from "./provider.ts";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

export const makeSandboxName = (length = 6) =>
  Array.from({ length }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");

// The name `makeSandboxName` makes.
export const MadeSandboxName = Schema.String.pipe(
  Schema.pattern(/^[a-z0-9]{6}$/),
);

// <provider>:<name>, with an optional <region> between for a Provider
// whose names are regional.
const ID_PATTERN =
  /^([a-z][a-z0-9-]*):(?:([a-z][a-z0-9-]*):)?([A-Za-z0-9][A-Za-z0-9._-]*)$/;

const SandboxId = Schema.Struct({
  provider: Schema.String,
  region: Schema.UndefinedOr(Schema.String),
  name: Schema.String,
});
type SandboxId = typeof SandboxId.Type;

export const formatSandboxId = (id: SandboxId) =>
  id.region === undefined
    ? `${id.provider}:${id.name}`
    : `${id.provider}:${id.region}:${id.name}`;

const SandboxIdText = Schema.transformOrFail(Schema.String, SandboxId, {
  strict: true,
  decode: (raw, _, ast) => {
    const match = ID_PATTERN.exec(raw);
    const provider = match?.[1];
    const name = match?.[3];
    return provider === undefined || name === undefined
      ? ParseResult.fail(new ParseResult.Type(ast, raw))
      : ParseResult.succeed({ provider, region: match?.[2], name });
  },
  encode: (id) => ParseResult.succeed(formatSandboxId(id)),
});

// The stem a Sandbox's runtime files live under: `<region>:<name>`, like
// the Sandbox id itself, so names that collide across regions keep their
// own files.
export const fileStem = (id: {
  readonly name: string;
  readonly region: string | undefined;
}) => (id.region === undefined ? id.name : `${id.region}:${id.name}`);

const parseSandboxId = Effect.fn("sandboxId.parseSandboxId")(function* (
  raw: string,
  known: ReadonlyArray<string>,
) {
  const { provider, region, name } = yield* Schema.decodeUnknown(SandboxIdText)(
    raw,
  ).pipe(Effect.mapError(() => new BadSandboxIdError({ id: raw })));
  if (!known.includes(provider)) {
    return yield* new UnknownProviderError({
      provider,
      id: raw,
      known,
    });
  }
  return { provider, region, name };
});

export interface ResolvedSandboxId extends SandboxRef {
  readonly provider: Provider;
  readonly prefix: string;
}

export const resolveSandboxId = Effect.fn("sandboxId.resolveSandboxId")(
  function* (raw: string, providers: ReadonlyMap<string, ProviderEntry>) {
    const parsed = yield* parseSandboxId(
      raw,
      [...providers.values()].map((entry) => entry.idPrefix),
    );
    const entry = [...providers.values()].find(
      (candidate) => candidate.idPrefix === parsed.provider,
    );
    if (entry === undefined) {
      return yield* Effect.die(
        new Error(`prefix ${parsed.provider} parsed but maps to no Provider`),
      );
    }
    const provider = yield* entry.load;
    if (provider.regions === undefined) {
      if (parsed.region !== undefined) {
        return yield* new BadSandboxIdError({ id: raw });
      }
      return {
        provider,
        prefix: parsed.provider,
        name: parsed.name,
        region: undefined,
      };
    }
    if (parsed.region === undefined) {
      return yield* new NoRegionError({ id: raw });
    }
    if (!provider.regions.known.includes(parsed.region)) {
      return yield* new UnknownRegionError({
        provider: provider.name,
        region: parsed.region,
        known: provider.regions.known,
        id: raw,
      });
    }
    return {
      provider,
      prefix: parsed.provider,
      name: parsed.name,
      region: parsed.region,
    };
  },
);
