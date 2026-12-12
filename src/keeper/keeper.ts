import type { Socket } from "node:net";
import { type CommandExecutor, FileSystem } from "@effect/platform";
import {
  Clock,
  Data,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Mailbox,
  Runtime,
  Schedule,
  Stream,
} from "effect";
import { runCommand } from "../command-checks.ts";
import {
  BadRequestError,
  causeText,
  ProviderError,
  SandboxGoneError,
} from "../errors.ts";
import type { ExecOptions } from "../provider.ts";
import { Providers } from "../provider.ts";
import { resolveSandboxId } from "../sandbox-id.ts";
import { programOf, writeKeeperLog } from "./keeper-log.ts";
import { holdKeeper, keeperAnswers } from "./lifecycle.ts";
import { keeperPathsOf } from "./paths.ts";
import {
  type CallerMessage,
  callerReader,
  sendEvent,
  sendFailure,
  sendInfo,
} from "./protocol.ts";

// The socket did not take a frame: the Caller is gone.
class SocketWriteError extends Data.TaggedError("SocketWriteError")<{
  readonly detail: string;
}> {
  get message() {
    return this.detail;
  }
}

// What the Caller's next line is: "Request", the request line; "Plain", no
// stdin, the exec is forked off the line handler; "Stdin", the Mailbox feeds
// the exec's stdin from the lines that follow.
type KeeperInput =
  | { readonly _tag: "Request" }
  | { readonly _tag: "Plain" }
  | {
      readonly _tag: "Stdin";
      readonly mailbox: Mailbox.Mailbox<Uint8Array, ProviderError>;
    };

// What kind of error ended a command, for the Keeper log: its tag, never
// its text.
const errorKind = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  typeof error._tag === "string"
    ? error._tag
    : "unknown";

export const runKeeper = Effect.fn("keeper.runKeeper")(function* (
  rawId: string,
  // Set for an early Keeper: it waits for the made mark until then.
  giveUpAt?: Date,
  // Succeeded once the socket listens, so an in-process caller can wait
  // for it.
  listening?: Deferred.Deferred<void>,
) {
  const providers = yield* Providers;
  const id = yield* resolveSandboxId(rawId, providers);
  const provider = id.provider;
  const paths = yield* keeperPathsOf(id);
  if (yield* keeperAnswers(paths.socket)) {
    return;
  }
  const fs = yield* FileSystem.FileSystem;
  const madeOrLate = (limit: Date) =>
    Effect.gen(function* () {
      if (
        yield* fs.exists(paths.made).pipe(Effect.orElseSucceed(() => false))
      ) {
        return true;
      }
      if ((yield* Clock.currentTimeMillis) >= limit.getTime()) {
        return yield* new ProviderError({
          provider: provider.name,
          reason: "the Sandbox was not made in time; the Keeper gave up",
        });
      }
      return false;
    });
  const ready =
    giveUpAt === undefined
      ? undefined
      : madeOrLate(giveUpAt).pipe(
          Effect.repeat({
            schedule: Schedule.spaced(Duration.millis(100)),
            until: (made) => made,
          }),
          Effect.asVoid,
        );

  const serve = Effect.scoped(
    Effect.gen(function* () {
      const connection = yield* provider.connect(id, ready);
      const runtime = yield* Effect.runtime<
        CommandExecutor.CommandExecutor | FileSystem.FileSystem
      >();
      const handleClient = (socket: Socket) => {
        // The Keeper logs its own kind for a Caller that left, apart from a
        // Provider fault.
        const toSocketError = (send: Effect.Effect<void, ProviderError>) =>
          send.pipe(
            Effect.mapError(
              (error) => new SocketWriteError({ detail: error.reason }),
            ),
          );
        const reader = callerReader();
        // The lines in hand: a Caller that gives up writes its give-up
        // frame and closes at once, so the close waits for that frame.
        let handling: Promise<unknown> = Promise.resolve();
        let input: KeeperInput = { _tag: "Request" };
        let inputEnded = false;
        let execDone = false;
        let closeSocket = false;
        // The command's own fiber, so a Caller who leaves or gives up ends
        // it, and with it the ssh or docker exec and the Deadline push.
        let running: Fiber.RuntimeFiber<void> | undefined;
        let execEnded = false;
        // How an ended command ended, for the Keeper log: set only when the
        // Caller ends it.
        let ending: "gave up" | "Caller left" | undefined;
        const endExec = (why: "gave up" | "Caller left") => {
          // The first reason wins: a Caller that gave up also closes.
          if (running !== undefined && !execEnded && ending === undefined) {
            ending = why;
            void Runtime.runPromiseExit(runtime)(Fiber.interrupt(running));
          }
        };

        const runExec = (
          argv: ReadonlyArray<string>,
          options?: ExecOptions,
        ) => {
          const tally: {
            out: number;
            err: number;
            exit: number | undefined;
            firstMs: number | undefined;
          } = { out: 0, err: 0, exit: undefined, firstMs: undefined };
          let logged = false;
          const log = (start: number, ended: string) =>
            Effect.flatMap(Clock.currentTimeMillis, (now) => {
              if (logged) {
                return Effect.void;
              }
              logged = true;
              return writeKeeperLog(paths.log, {
                at: new Date(now),
                kind: "exec",
                program: programOf(argv),
                ...tally,
                tookMs: now - start,
                ended,
              });
            });
          return Effect.flatMap(Clock.currentTimeMillis, (start) =>
            runCommand(connection, argv, options).pipe(
              Stream.runForEach((event) => {
                if (event._tag !== "Exit") {
                  if (event._tag === "Stdout") {
                    tally.out += event.bytes.length;
                  } else {
                    tally.err += event.bytes.length;
                  }
                  const send = toSocketError(
                    sendEvent(socket, provider.name, event),
                  );
                  // An empty chunk carries no byte, so it is not the first.
                  return tally.firstMs === undefined && event.bytes.length > 0
                    ? Effect.flatMap(Clock.currentTimeMillis, (now) => {
                        tally.firstMs = now - start;
                        return send;
                      })
                    : send;
                }
                // The Caller may close as soon as it reads the exit, so the
                // command counts as ended, and is logged, before it goes.
                tally.exit = event.code;
                execEnded = true;
                return log(start, "done").pipe(
                  Effect.zipRight(
                    toSocketError(sendEvent(socket, provider.name, event)),
                  ),
                );
              }),
              Effect.as("done"),
              // Logged before the error goes out, as the exit is. The log
              // takes only the error's kind: its text can hold the command
              // line (ADR 0019).
              Effect.catchAll((error) => {
                const ended =
                  error instanceof SandboxGoneError
                    ? "gone"
                    : `error: ${errorKind(error)}`;
                return log(start, ended).pipe(
                  Effect.zipRight(
                    toSocketError(sendFailure(socket, provider.name, error)),
                  ),
                  Effect.orElseSucceed(() => undefined),
                  Effect.as(ended),
                );
              }),
              Effect.onExit((exit) =>
                log(
                  start,
                  ending ?? (Exit.isSuccess(exit) ? exit.value : "Caller left"),
                ),
              ),
              Effect.asVoid,
              Effect.ensuring(
                Effect.sync(() => {
                  execEnded = true;
                  // A command may exit before its input ends (tar -x
                  // stops at the end-of-archive marker); drain the
                  // remaining input frames so the client can finish
                  // writing before the socket closes. Shutting the
                  // Mailbox down wakes an offer parked on a full one and
                  // drops input no one will read; `end` would leave that
                  // offer parked until a take that never comes.
                  if (input._tag === "Stdin" && !inputEnded) {
                    execDone = true;
                    void Runtime.runPromiseExit(runtime)(
                      input.mailbox.shutdown,
                    );
                  } else {
                    socket.end();
                    socket.destroy();
                  }
                }),
              ),
            ),
          );
        };

        const failInput = (reason: string) =>
          input._tag !== "Stdin" || inputEnded
            ? Effect.void
            : Effect.asVoid(
                input.mailbox.fail(
                  new ProviderError({ provider: id.provider.name, reason }),
                ),
              );

        const handleMessage = Effect.fn("keeper.handleMessage")(function* (
          message: CallerMessage,
        ) {
          if (input._tag === "Request") {
            if (message._tag !== "Request") {
              return yield* new BadRequestError();
            }
            const { request } = message;
            if (request._tag === "Info") {
              input = { _tag: "Plain" };
              closeSocket = true;
              yield* toSocketError(
                sendInfo(socket, provider.name, connection.info),
              );
              const now = yield* Clock.currentTimeMillis;
              yield* writeKeeperLog(paths.log, {
                at: new Date(now),
                kind: "info",
                program: "-",
                out: 0,
                err: 0,
                exit: undefined,
                firstMs: undefined,
                tookMs: 0,
                ended: "done",
              });
            } else if (request.stdin) {
              const mailbox = yield* Mailbox.make<Uint8Array, ProviderError>(
                16,
              );
              input = { _tag: "Stdin", mailbox };
              // forkDaemon: the exec must outlive this line-handler fiber
              // (a plain fork would be interrupted when the handler ends).
              running = yield* Effect.forkDaemon(
                runExec(request.argv, {
                  stdin: Mailbox.toStream(mailbox),
                }),
              );
            } else {
              input = { _tag: "Plain" };
              // Forked as stdin mode is, so the socket keeps reading while
              // the command runs and sees the Caller leave.
              running = yield* Effect.forkDaemon(runExec(request.argv));
            }
          } else if (input._tag === "Plain") {
            // Only a give-up means anything after a plain request.
            if (message._tag === "Input" && message.input._tag === "GiveUp") {
              endExec("gave up");
            }
          } else {
            const { mailbox } = input;
            if (message._tag !== "Input") {
              return yield* new ProviderError({
                provider: id.provider.name,
                reason: "bad input frame",
              });
            }
            const frame = message.input;
            // A give-up counts even after the input ended: a build sends
            // its whole script, then runs.
            if (frame._tag === "GiveUp") {
              endExec("gave up");
            } else if (inputEnded) {
              // The input is over; later input frames mean nothing.
            } else if (frame._tag === "Stdin") {
              if (!execDone) {
                yield* mailbox.offer(frame.bytes);
              }
            } else {
              inputEnded = true;
              if (execDone) {
                closeSocket = true;
              } else {
                yield* mailbox.end;
              }
            }
          }
        });

        socket.on("data", (chunk) => {
          reader.add(chunk);
          socket.pause();
          handling = Runtime.runPromiseExit(runtime)(
            Effect.gen(function* () {
              let message = reader.next();
              while (message !== undefined) {
                yield* handleMessage(message);
                message = reader.next();
              }
            }).pipe(
              Effect.catchAll((error) =>
                (input._tag === "Stdin"
                  ? failInput(causeText(error))
                  : Effect.andThen(
                      Effect.sync(() => {
                        closeSocket = true;
                      }),
                      toSocketError(sendFailure(socket, provider.name, error)),
                    )
                ).pipe(Effect.orElseSucceed(() => undefined)),
              ),
              Effect.ensuring(
                Effect.sync(() => {
                  if (closeSocket) {
                    socket.end();
                    socket.destroy();
                  } else {
                    socket.resume();
                  }
                }),
              ),
            ),
          );
        });

        socket.once("close", () => {
          void handling.then(() => {
            endExec("Caller left");
            if (input._tag === "Stdin" && !inputEnded) {
              inputEnded = true;
              void Runtime.runPromiseExit(runtime)(
                input.mailbox.fail(
                  new ProviderError({
                    provider: id.provider.name,
                    reason:
                      "the client closed the connection before the input ended",
                  }),
                ),
              );
            }
          });
        });
      };
      const started = yield* holdKeeper(id, handleClient);
      if (!started) {
        return;
      }
      if (listening !== undefined) {
        yield* Deferred.succeed(listening, undefined);
      }
      // The gone-watch reads over the Keeper's own link, first one interval
      // after the Keeper serves: connect has just read the Sandbox. A gone
      // Sandbox ends the Keeper. A link error does not: the next read or
      // command opens the link again, and the command that meets the error
      // gets it.
      yield* Effect.schedule(
        connection.get.pipe(
          Effect.catchIf(
            (error) => !(error instanceof SandboxGoneError),
            () => Effect.void,
          ),
        ),
        Schedule.spaced(Duration.seconds(2)),
      );
    }),
  );

  yield* serve;
});
