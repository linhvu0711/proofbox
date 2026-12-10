import { Effect, ParseResult, Schema } from "effect";
import { BadSpanError } from "../errors.ts";

export const MAX_SIZE_DEFAULT = 500_000_000;

const SIZE_PATTERN = /^([1-9][0-9]*)(MB|GB)$/;

const badMaxSize = (value: string) =>
  new BadSpanError({
    flag: "max-size",
    value,
    units: ["MB", "GB"],
    example: "800MB",
  });

// The inverse of parseMaxSize: GB when the bytes are whole GB, else MB.
export const formatMaxSize = (bytes: number): string =>
  bytes % 1_000_000_000 === 0
    ? `${bytes / 1_000_000_000}GB`
    : `${bytes / 1_000_000}MB`;

// A byte count as `--max-size` takes it, `<count>MB` or `<count>GB`.
const MaxSizeText = Schema.transformOrFail(
  Schema.String,
  Schema.Number.pipe(Schema.int(), Schema.positive()),
  {
    strict: true,
    decode: (value, _, ast) => {
      const match = SIZE_PATTERN.exec(value);
      return match === null
        ? ParseResult.fail(new ParseResult.Type(ast, value))
        : ParseResult.succeed(
            Number(match[1]) * (match[2] === "MB" ? 1_000_000 : 1_000_000_000),
          );
    },
    encode: (bytes) => ParseResult.succeed(formatMaxSize(bytes)),
  },
);

export const parseMaxSize = Effect.fn("maxSize.parseMaxSize")(
  (value: string): Effect.Effect<number, BadSpanError> =>
    Schema.decodeUnknown(MaxSizeText)(value).pipe(
      Effect.mapError(() => badMaxSize(value)),
    ),
);
