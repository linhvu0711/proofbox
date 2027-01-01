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

const READY = "\x1fproofbox-ready\n";
const MARK = "\x1fproofbox-started\n";

// What the remote shell runs: it says it is ready, reads the command line,
// prints the mark on both streams, and becomes the shell sshd would have
// started for the command. `read` takes no byte past the line, so the rest
// of stdin stays for the command. A line cut short runs nothing.
const WAIT = `printf '\\037proofbox-ready\\n' && IFS= read -r c && printf '\\037proofbox-started\\n' && printf '\\037proofbox-started\\n' >&2 && exec "$SHELL" -c "$(printf %b "$c")"`;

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
  // What the session gives after its ready mark.
  readonly events: Stream.Stream<ExecEvent, ProviderError>;
  // Ends once a mark says that the command runs.
  readonly started: Deferred.Deferred<void>;
  // What to write to the session, given once: the command line, then the
  // command's input.
  readonly stdin: Deferred.Deferred<Stream.Stream<Uint8Array, ProviderError>>;
}

type Slot =
  | { readonly _tag: "Empty" }
  | { readonly _tag: "Opening" }
  | { readonly _tag: "Waiting"; readonly session: Session }
  // The link is closed: no session may open any more.
  | { readonly _tag: "Closed" };

const closeSession = (session: Session) =>
  Scope.close(session.scope, Exit.void);

const fail = (reason: string) =>
  new ProviderError({ provider: "namespace", reason });

// Starts a session in the caller's scope and waits for its ready mark. One
// that ends first, as over sshd's session limit, gives none.
const startSession = Effect.fn("waitingSession.startSession")(function* (
  command: Command.Command,
) {
  const process = yield* Command.start(command);
  const started = yield* Deferred.make<void>();
  const stdin =
    yield* Deferred.make<Stream.Stream<Uint8Array, ProviderError>>();
  const feed = Deferred.await(stdin).pipe(
    Effect.flatMap(Stream.run(process.stdin)),
    // A dead session refuses the command line; its exit says what to do.
    Effect.catchAll((error) =>
      Effect.flatMap(Deferred.isDone(started), (running) =>
        running ? Effect.fail(fail(causeText(error))) : Effect.void,
      ),
    ),
  );
  const pull = yield* Stream.toPull(processEvents(process, feed, { fail }));
  const untilReady = (
    seen: Buffer,
  ): Effect.Effect<void, Option.Option<ProviderError>> =>
    Effect.flatMap(pull, (events) => {
      const all = Buffer.concat([
        seen,
        ...Array.from(events).flatMap((event) =>
          event._tag === "Stdout" ? [event.bytes] : [],
        ),
      ]);
      return all.includes(READY, 0, "latin1") ? Effect.void : untilReady(all);
    });
  yield* untilReady(Buffer.alloc(0));
  return {
    process,
    events: Stream.fromPull(Effect.succeed(pull)),
    started,
    stdin,
  } satisfies Omit<Session, "scope">;
});

// Gives each stream from its mark on, and ends `started` at the first one.
// With no mark, only an exit code of the remote shell proves that the
// command did not run: ssh's own 255 can mean that the mark was lost. The
// first fails with NeverStartedError; else what was held goes out before the
// exit.
const fromMark = ({ events, started }: Session) =>
  Stream.suspend(() => {
    const marked = new Set<ExecEvent["_tag"]>();
    const held = new Map<"Stdout" | "Stderr", Buffer>();
    const step = Effect.fnUntraced(function* (event: ExecEvent) {
      if (event._tag === "Exit") {
        if (marked.size === 0 && event.code !== 255) {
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

const runOn = (
  session: Session,
  commandLine: string,
  options: ExecOptions | undefined,
) =>
  Stream.unwrap(
    Effect.as(
      Deferred.succeed(
        session.stdin,
        Stream.concat(
          Stream.make(encodeLine(commandLine)),
          // Input can be read only once, so it waits until the command has
          // surely started.
          options?.stdin === undefined
            ? Stream.empty
            : Stream.unwrap(
                Effect.as(Deferred.await(session.started), options.stdin),
              ),
        ),
      ),
      fromMark(session),
    ),
  );

// Opens the waiting session of one link. It lives until the scope, the
// link's own, closes.
export const openWaitingSession = Effect.fn(
  "waitingSession.openWaitingSession",
)(function* (link: {
  readonly executor: CommandExecutor.CommandExecutor;
  // The ssh call that runs a remote line on this link, and on no other
  // connection.
  readonly ssh: (commandLine: string) => Command.Command;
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
  const open = Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const session = yield* restore(startSession(link.ssh(WAIT))).pipe(
        Effect.provideService(CommandExecutor.CommandExecutor, link.executor),
        Scope.extend(scope),
        Effect.exit,
      );
      const last = yield* Ref.getAndUpdate(
        slot,
        (now): Slot =>
          now._tag === "Closed"
            ? now
            : Exit.isSuccess(session)
              ? { _tag: "Waiting", session: { ...session.value, scope } }
              : { _tag: "Empty" },
      );
      if (last._tag === "Closed" || Exit.isFailure(session)) {
        yield* Scope.close(scope, Exit.void);
      }
    }),
  );
  yield* open;

  // The waiting session, now the caller's: its scope closes it.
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
      return Option.none<Session>();
    }
    const { session } = last;
    yield* Effect.addFinalizer(() => closeSession(session));
    const alive = yield* session.process.isRunning.pipe(
      Effect.orElseSucceed(() => false),
    );
    return alive ? Option.some(session) : Option.none();
  }).pipe(Effect.uninterruptible);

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
                onSome: (session) =>
                  runOn(session, commandLine, options).pipe(
                    Stream.catchTag("NeverStartedError", () => own),
                  ),
              }),
            ),
          ),
  } satisfies WaitingSession;
});
