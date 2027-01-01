import { Command, CommandExecutor } from "@effect/platform";
import {
  Data,
  Deferred,
  Effect,
  ExecutionStrategy,
  Exit,
  Option,
  Ref,
  Scope,
  Stream,
} from "effect";
import { processEvents } from "../command-events.ts";
import {
  causeText,
  ProviderError,
  type ProviderUnavailableError,
} from "../errors.ts";
import type { ExecEvent, ExecOptions } from "../provider.ts";

// One ssh session kept open ahead on the Keeper's link. Its remote shell
// waits for a command line on stdin, so a command that takes it does not
// pay the round trip that opens a session.

export type SessionStream = Stream.Stream<
  ExecEvent,
  ProviderError | ProviderUnavailableError
>;

export interface WaitingSession {
  // Runs a command on the waiting session and opens the next one in the
  // background. The command runs as `own` when no session waits, or when
  // the one it took surely never started it.
  readonly run: (
    commandLine: string,
    options: ExecOptions | undefined,
    own: SessionStream,
  ) => SessionStream;
}

const MARK = "\x1fproofbox-session\n";

// What the remote shell runs: it reads the command line, prints the mark on
// both streams, and becomes the shell sshd would have started for the
// command. `read` takes no byte past the line, so the rest of stdin stays
// for the command. A line cut short runs nothing.
const WAIT = `IFS= read -r c && printf '\\037proofbox-session\\n' && printf '\\037proofbox-session\\n' >&2 && exec "$SHELL" -c "$(printf %b "$c")"`;

// The command line as one line of ASCII that `printf %b` turns back.
const encodeLine = (commandLine: string) =>
  new TextEncoder().encode(
    `${Array.from(new TextEncoder().encode(commandLine), (byte) => {
      const char = String.fromCharCode(byte);
      if (char === "\\") {
        return "\\\\";
      }
      return byte < 0x20 || byte > 0x7e
        ? `\\0${byte.toString(8).padStart(3, "0")}`
        : char;
    }).join("")}\n`,
  );

// The session ended and its command never ran.
class NeverStartedError extends Data.TaggedError("NeverStartedError") {}

interface Session {
  readonly process: CommandExecutor.Process;
  readonly scope: Scope.CloseableScope;
}

type Slot =
  | { readonly _tag: "Empty" }
  | { readonly _tag: "Opening" }
  | { readonly _tag: "Waiting"; readonly session: Session }
  // The link is closed: no session may open any more.
  | { readonly _tag: "Closed" };

const closeSession = (session: Session) =>
  Scope.close(session.scope, Exit.void);

// Gives each stream from its mark on, and succeeds `started` at the first
// one. An end with no mark fails with NeverStartedError when `neverStarted`
// says so; else what was held goes out before the exit.
const fromMark = <E>(
  events: Stream.Stream<ExecEvent, E>,
  started: Deferred.Deferred<void>,
  neverStarted: Effect.Effect<boolean>,
): Stream.Stream<ExecEvent, E | NeverStartedError> =>
  Stream.suspend(() => {
    const marked = new Set<ExecEvent["_tag"]>();
    const held = new Map<"Stdout" | "Stderr", Buffer>();
    const step = Effect.fnUntraced(function* (event: ExecEvent) {
      if (event._tag === "Exit") {
        if (marked.size === 0 && (yield* neverStarted)) {
          return yield* new NeverStartedError();
        }
        const rest = Array.from(
          held,
          ([_tag, bytes]): ExecEvent => ({ _tag, bytes }),
        );
        return [...rest, event];
      }
      if (marked.has(event._tag)) {
        return [event];
      }
      const all = Buffer.concat([
        held.get(event._tag) ?? Buffer.alloc(0),
        event.bytes,
      ]);
      const at = all.indexOf(MARK, 0, "latin1");
      if (at === -1) {
        held.set(event._tag, all);
        return [];
      }
      held.delete(event._tag);
      marked.add(event._tag);
      yield* Deferred.succeed(started, undefined);
      const bytes = all.subarray(at + MARK.length);
      return bytes.length === 0 ? [] : [{ ...event, bytes }];
    });
    return events.pipe(
      Stream.mapEffect((event) => step(event)),
      Stream.flattenIterables,
    );
  });

// Opens the waiting session of one link. It lives until the scope, the
// link's own, closes.
export const openWaitingSession = Effect.fn(
  "waitingSession.openWaitingSession",
)(function* (link: {
  readonly executor: CommandExecutor.CommandExecutor;
  // The ssh call that runs a remote line on this link, and on no other
  // connection.
  readonly ssh: (commandLine: string) => Command.Command;
  readonly isUp: Effect.Effect<boolean>;
}) {
  // Closes after the slot: a session still opening then finds the slot
  // closed.
  const openings = yield* Scope.fork(
    yield* Effect.scope,
    ExecutionStrategy.sequential,
  );
  const slot = yield* Ref.make<Slot>({ _tag: "Opening" });
  yield* Effect.addFinalizer(() =>
    Effect.flatMap(Ref.getAndSet(slot, { _tag: "Closed" }), (last) =>
      last._tag === "Waiting" ? closeSession(last.session) : Effect.void,
    ),
  );
  // Not interruptible: a close waits for the start, then ends the process.
  const open = Effect.gen(function* () {
    const own = yield* Scope.make();
    const process = yield* Command.start(link.ssh(WAIT)).pipe(
      Effect.provideService(CommandExecutor.CommandExecutor, link.executor),
      Scope.extend(own),
      Effect.option,
    );
    const next: Slot = Option.match(process, {
      onNone: () => ({ _tag: "Empty" }),
      onSome: (process) => ({
        _tag: "Waiting",
        session: { process, scope: own },
      }),
    });
    const last = yield* Ref.getAndUpdate(slot, (now) =>
      now._tag === "Closed" ? now : next,
    );
    if (last._tag === "Closed") {
      yield* Scope.close(own, Exit.void);
    }
  }).pipe(Effect.uninterruptible);
  yield* open;

  // The waiting process, now the caller's: its scope closes it.
  const take = Effect.gen(function* () {
    const last = yield* Ref.getAndUpdate(
      slot,
      (now): Slot =>
        now._tag === "Waiting" || now._tag === "Empty"
          ? { _tag: "Opening" }
          : now,
    );
    if (last._tag === "Waiting" || last._tag === "Empty") {
      yield* Effect.forkIn(open, openings);
    }
    if (last._tag !== "Waiting") {
      return Option.none<CommandExecutor.Process>();
    }
    const { session } = last;
    yield* Effect.addFinalizer(() => closeSession(session));
    const alive = yield* session.process.isRunning.pipe(
      Effect.orElseSucceed(() => false),
    );
    return alive ? Option.some(session.process) : Option.none();
  }).pipe(Effect.uninterruptible);

  // With no mark, only a link that is still up proves that the command did
  // not run: a dead link can lose the mark. The slot is read last, since a
  // reopen closes it before the new link answers.
  const neverStarted = Effect.zipWith(
    link.isUp,
    Ref.get(slot),
    (up, now) => up && now._tag !== "Closed",
  );

  const runOn = (
    process: CommandExecutor.Process,
    commandLine: string,
    options: ExecOptions | undefined,
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        // Input can be read only once, so it waits until the command has
        // surely started.
        const input =
          options?.stdin === undefined
            ? Stream.empty
            : Stream.unwrap(Effect.as(Deferred.await(started), options.stdin));
        const fail = (reason: string) =>
          new ProviderError({ provider: "namespace", reason });
        const feed = Stream.make(encodeLine(commandLine)).pipe(
          Stream.concat(input),
          Stream.run(process.stdin),
          // A dead session refuses the command line; its exit says what to
          // do.
          Effect.catchAll((error) =>
            Effect.flatMap(Deferred.isDone(started), (running) =>
              running ? Effect.fail(fail(causeText(error))) : Effect.void,
            ),
          ),
        );
        return fromMark(
          processEvents(process, feed, { fail }),
          started,
          neverStarted,
        );
      }),
    );

  return {
    run: (commandLine, options, own) =>
      // A shell drops a NUL byte and would run what is left.
      commandLine.includes("\0")
        ? own
        : Stream.unwrapScoped(
            Effect.map(
              take,
              Option.match({
                onNone: () => own,
                onSome: (process) =>
                  runOn(process, commandLine, options).pipe(
                    Stream.catchTag("NeverStartedError", () => own),
                  ),
              }),
            ),
          ),
  } satisfies WaitingSession;
});
