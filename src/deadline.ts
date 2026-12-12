import {
  Clock,
  Duration,
  Effect,
  Option,
  ParseResult,
  Schedule,
  Schema,
} from "effect";
import { BadSpanError } from "./errors.ts";
import type {
  Os,
  Provider,
  SandboxCallError,
  SandboxInfo,
  SandboxRef,
} from "./provider.ts";

export const idleDefault = (os: Os): Duration.Duration =>
  os === "macos" ? Duration.minutes(5) : Duration.minutes(15);

export const MAX_LIFE_DEFAULT = Duration.hours(3);

const SpanUnit = Schema.Literal("ms", "s", "m", "h", "d", "y");

interface SpanSpec {
  readonly units: ReadonlyArray<typeof SpanUnit.Type>;
  readonly zero: boolean;
  readonly example: string;
}

const IDLE_SPAN: SpanSpec = {
  units: ["s", "m", "h"],
  zero: false,
  example: "15m",
};

export const PACE_SPAN: SpanSpec = {
  units: ["ms", "s"],
  zero: true,
  example: "400ms",
};

export const TOKEN_SPAN: SpanSpec = {
  units: ["h", "d", "y"],
  zero: false,
  example: "30d",
};

// A `y` is 365 days.
const UNIT_MILLIS: Record<typeof SpanUnit.Type, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  y: 31_536_000_000,
};

// The inverse of parseSpan: the largest unit of the spec that divides the
// span evenly, so `formatSpan(Duration.hours(3))` is "3h".
export const formatSpan = (
  span: Duration.Duration,
  spec: SpanSpec = IDLE_SPAN,
): string => {
  const millis = Duration.toMillis(span);
  const units = [...spec.units].sort((a, b) => UNIT_MILLIS[b] - UNIT_MILLIS[a]);
  const unit =
    units.find((each) => millis > 0 && millis % UNIT_MILLIS[each] === 0) ??
    units[units.length - 1] ??
    "ms";
  return `${millis / UNIT_MILLIS[unit]}${unit}`;
};

const spanPattern = (spec: SpanSpec): RegExp => {
  // Longest unit first so "ms" wins over "s".
  const units = [...spec.units].sort((a, b) => b.length - a.length).join("|");
  const number = spec.zero ? "0|[1-9][0-9]*" : "[1-9][0-9]*";
  return new RegExp(`^(${number})(${units})$`);
};

export const parseSpan = Effect.fn("deadline.parseSpan")(function* (
  flag: string,
  value: string,
  spec: SpanSpec = IDLE_SPAN,
) {
  const match = spanPattern(spec).exec(value);
  const unit = Schema.decodeUnknownOption(SpanUnit)(match?.[2]);
  const millis =
    match === null || Option.isNone(unit)
      ? Number.NaN
      : Number(match[1]) * UNIT_MILLIS[unit.value];
  const now = yield* Clock.currentTimeMillis;
  if (
    !Number.isFinite(millis) ||
    Number.isNaN(new Date(now + millis).getTime())
  ) {
    return yield* new BadSpanError({
      flag,
      value,
      units: spec.units,
      example: spec.example,
    });
  }
  return Duration.millis(millis);
});

// The Deadline file holds whole epoch seconds and a newline, since the
// Sandbox's own scripts read it too (images/linux/init.sh).
export const deadlineSeconds = (deadline: Date): number =>
  Math.floor(deadline.getTime() / 1000);

// The seconds a Sandbox's own clock adds to reach `deadline`, rounded up so
// the write never falls short.
export const secondsLeft = (deadline: Date, nowMillis: number): number =>
  Math.ceil((deadline.getTime() - nowMillis) / 1000);

export const deadlineText = (deadline: Date): string =>
  `${deadlineSeconds(deadline)}\n`;

const DeadlineText = Schema.transformOrFail(
  Schema.String,
  Schema.DateFromSelf,
  {
    strict: true,
    decode: (text, _, ast) => {
      const match = /^([0-9]+)\n?$/.exec(text);
      return match === null
        ? ParseResult.fail(new ParseResult.Type(ast, text))
        : ParseResult.succeed(new Date(Number(match[1]) * 1000));
    },
    encode: (deadline) => ParseResult.succeed(deadlineText(deadline)),
  },
);

export const parseDeadline = (text: string): Option.Option<Date> =>
  Schema.decodeUnknownOption(DeadlineText)(text);

export const nextDeadline = (options: {
  readonly now: Date;
  readonly idle: Duration.Duration;
  readonly maxLifeAt: Date;
}): Date => {
  const pushed = new Date(
    options.now.getTime() + Duration.toMillis(options.idle),
  );
  return pushed < options.maxLifeAt ? pushed : options.maxLifeAt;
};

// Room for create's own last steps (the desktop wait and the bundle checks
// in Docker, the state write on a Mac): the first Deadline is set before
// them and the first push comes after, and the Linux watchdog
// (images/linux/init.sh) deletes the container at the first Deadline.
export const FIRST_DEADLINE_GRACE = Duration.seconds(60);

export const firstDeadline = (options: {
  readonly now: Date;
  readonly idle: Duration.Duration;
  readonly maxLifeAt: Date;
}): Date =>
  nextDeadline({
    ...options,
    idle: Duration.sum(options.idle, FIRST_DEADLINE_GRACE),
  });

export const pushInterval = (idle: Duration.Duration): Duration.Duration =>
  Duration.unsafeDivide(idle, 3);

// Pushes the Deadline every third of the idle time, the first push one
// interval in, for as long as it runs. It never ends on its own; a failed
// push fails it, so a run raced or streamed against it ends with that error.
export const pushLoop = Effect.fn("deadline.pushLoop")(function* <E, R>(
  push: Effect.Effect<void, E, R>,
  idle: Duration.Duration,
) {
  yield* Effect.schedule(push, Schedule.spaced(pushInterval(idle)));
  return yield* Effect.never;
});

// The Deadline one push sets now: idle from now, capped at max life.
export const pushedDeadline = Effect.fn("deadline.pushedDeadline")(
  (info: SandboxInfo): Effect.Effect<Date> =>
    Effect.map(Clock.currentTimeMillis, (millis) =>
      nextDeadline({
        now: new Date(millis),
        idle: Duration.seconds(info.idleSeconds),
        maxLifeAt: info.maxLifeAt,
      }),
    ),
);

// One push of the Sandbox Deadline: idle from `now`, capped at max life.
export const deadlinePush = Effect.fn("deadline.deadlinePush")(
  (
    provider: Provider,
    sandbox: SandboxRef,
    info: SandboxInfo,
  ): Effect.Effect<void, SandboxCallError> =>
    Effect.flatMap(pushedDeadline(info), (deadline) =>
      provider.extend(sandbox, deadline),
    ),
);

export const withDeadlinePush = (
  provider: Provider,
  sandbox: SandboxRef,
  info: SandboxInfo,
) =>
  Effect.fn("deadline.withDeadlinePush")(function* <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) {
    const push = deadlinePush(provider, sandbox, info);
    yield* push;
    const result = yield* Effect.raceFirst(
      effect,
      pushLoop(push, Duration.seconds(info.idleSeconds)),
    );
    yield* push;
    return result;
  });
