import { createConnection, type Socket } from "node:net";
import { Effect, Either, Option, Schema, Stream } from "effect";
import {
  BadRequestError,
  causeText,
  jsonReason,
  KeeperLostError,
  LinkDroppedError,
  ProviderError,
  SandboxGoneError,
} from "../errors.ts";
import { type ExecEvent, SandboxInfo } from "../provider.ts";

const Count = Schema.Number.pipe(Schema.int(), Schema.nonNegative());

// A command to run, or a request for the Sandbox info the Keeper read at
// connect.
const RequestFrame = Schema.Union(
  Schema.Struct({
    exec: Schema.Array(Schema.String),
    stdin: Schema.optional(Schema.Literal(true)),
  }),
  Schema.Struct({ info: Schema.Literal(true) }),
);
type RequestFrame = typeof RequestFrame.Type;

const ReplyFrame = Schema.Union(
  Schema.Struct({ out: Schema.String }),
  Schema.Struct({ err: Schema.String }),
  // `kills`: the memory-kill counts read before and after the command.
  Schema.Struct({
    exit: Schema.Number,
    kills: Schema.optional(Schema.Tuple(Count, Count)),
  }),
  Schema.Struct({ fail: Schema.String }),
  // The Sandbox is gone; the id is the one its Provider names it by.
  Schema.Struct({ gone: Schema.String }),
  // The link broke after the command was sent: it may have run.
  Schema.Struct({ dropped: Schema.String }),
  Schema.Struct({ info: SandboxInfo }),
);
type ReplyFrame = typeof ReplyFrame.Type;

// What the Caller sends after a command's request: its stdin, the end of
// it, or that it gives up waiting (the Keeper ends the command, ADR 0019).
const InputFrame = Schema.Union(
  Schema.Struct({ in: Schema.String }),
  Schema.Struct({ end: Schema.Literal(true) }),
  Schema.Struct({ giveUp: Schema.Literal(true) }),
);
type InputFrame = typeof InputFrame.Type;

const encodeRequest = Schema.encodeSync(RequestFrame);
const encodeReply = Schema.encodeSync(ReplyFrame);
const decodeReplyLine = Schema.decodeUnknownEither(
  Schema.parseJson(ReplyFrame),
);
const decodeRequestLine = Schema.decodeUnknownOption(
  Schema.parseJson(RequestFrame),
);
const encodeInput = Schema.encodeSync(InputFrame);
const decodeInputLine = Schema.decodeUnknownOption(
  Schema.parseJson(InputFrame),
);

// What a Caller asks of a Keeper: run a command, with its stdin to follow
// or none, or send the Sandbox info the Keeper read at connect.
export type KeeperRequest =
  | {
      readonly _tag: "Exec";
      readonly argv: ReadonlyArray<string>;
      readonly stdin: boolean;
    }
  | { readonly _tag: "Info" };

// What a Caller sends after an exec request: a chunk of its stdin, the end
// of it, or that it gives up waiting (the Keeper ends the command, ADR
// 0019).
export type CallerInput =
  | { readonly _tag: "Stdin"; readonly bytes: Uint8Array }
  | { readonly _tag: "End" }
  | { readonly _tag: "GiveUp" };

// A line from the Caller as the Keeper reads it: the first line is the
// request, every later one input. A line that does not decode is bad.
export type CallerMessage =
  | { readonly _tag: "Request"; readonly request: KeeperRequest }
  | { readonly _tag: "BadRequest" }
  | { readonly _tag: "Input"; readonly input: CallerInput }
  | { readonly _tag: "BadInput" };

const codeOf = (cause: unknown) =>
  typeof cause === "object" && cause !== null && "code" in cause
    ? String(cause.code)
    : "";

// A connection to the Keeper socket at `socket`. A failure keeps the
// socket's code as its reason, so a Keeper that is not there is told apart.
export const connectKeeper = Effect.fn("protocol.connectKeeper")(function* (
  socket: string,
  provider: string,
) {
  return yield* Effect.async<Socket, ProviderError>((resume) => {
    const s = createConnection({ path: socket }, () =>
      resume(Effect.succeed(s)),
    );
    s.once("error", (error) => {
      s.destroy();
      resume(
        Effect.fail(
          new ProviderError({
            provider,
            reason: codeOf(error) || causeText(error),
          }),
        ),
      );
    });
  });
});

// One frame, one line. A failure keeps the socket's code as its reason, as
// connectKeeper does, so a Keeper that left before it read the request is
// told apart; the socket goes.
const writeFrame = Effect.fn("protocol.writeFrame")(function* (
  socket: Socket,
  provider: string,
  frame: unknown,
) {
  return yield* Effect.async<void, ProviderError>((resume) => {
    socket.write(`${JSON.stringify(frame)}\n`, (error) => {
      if (error) {
        socket.destroy();
      }
      resume(
        error
          ? Effect.fail(
              new ProviderError({
                provider,
                reason: codeOf(error) || causeText(error),
              }),
            )
          : Effect.void,
      );
    });
  });
});

// The frames of one reply, as the Keeper sends them. An exit, fail, gone,
// or info frame is the last one: the stream ends after it, and reads no
// later line. A line that does not decode fails with its decode error; a
// socket that closes or breaks before the last frame fails as lost. The
// socket goes when the stream ends.
const readReplies = (socket: Socket, provider: string) =>
  Stream.asyncPush<ReplyFrame, ProviderError | KeeperLostError>((emit) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        let pending = "";
        let done = false;
        socket.on("data", (chunk) => {
          if (done) {
            return;
          }
          pending += chunk.toString("utf8");
          let newline = pending.indexOf("\n");
          while (newline !== -1) {
            const line = pending.slice(0, newline);
            pending = pending.slice(newline + 1);
            newline = pending.indexOf("\n");
            Either.match(decodeReplyLine(line), {
              onLeft: (error) => {
                done = true;
                emit.fail(
                  new ProviderError({ provider, reason: jsonReason(error) }),
                );
              },
              onRight: (frame) => {
                emit.single(frame);
                if (!("out" in frame) && !("err" in frame)) {
                  done = true;
                  emit.end();
                }
              },
            });
            if (done) {
              return;
            }
          }
        });
        socket.once("close", () => {
          if (!done) {
            done = true;
            emit.fail(new KeeperLostError({}));
          }
        });
        socket.once("error", (error) => {
          if (!done) {
            done = true;
            emit.fail(new KeeperLostError({ reason: causeText(error) }));
          }
        });
      }),
      () =>
        Effect.sync(() => {
          socket.destroy();
        }),
    ),
  );

// Sends the Caller's request: the first line of a connection.
export const sendRequest = Effect.fn("protocol.sendRequest")(
  (socket: Socket, provider: string, request: KeeperRequest) =>
    writeFrame(
      socket,
      provider,
      encodeRequest(
        request._tag === "Info"
          ? { info: true }
          : request.stdin
            ? { exec: request.argv, stdin: true }
            : { exec: request.argv },
      ),
    ),
);

const inputFrame = (input: CallerInput): InputFrame => {
  switch (input._tag) {
    case "Stdin":
      return { in: Buffer.from(input.bytes).toString("base64") };
    case "End":
      return { end: true };
    case "GiveUp":
      return { giveUp: true };
  }
};

// Sends one input line after an exec request.
export const sendInput = Effect.fn("protocol.sendInput")(
  (socket: Socket, provider: string, input: CallerInput) =>
    writeFrame(socket, provider, encodeInput(inputFrame(input))),
);

// The events of one command, as the Keeper sends them, until its exit. The
// Keeper's gone, dropped, and fail replies fail the stream with the error
// they stand for; a socket that closes or breaks before the exit fails as
// lost. The socket goes when the stream ends.
export const readExecEvents = (
  socket: Socket,
  provider: string,
): Stream.Stream<
  ExecEvent,
  ProviderError | SandboxGoneError | LinkDroppedError | KeeperLostError
> =>
  readReplies(socket, provider).pipe(
    Stream.mapEffect(
      (
        frame,
      ): Effect.Effect<
        ExecEvent,
        ProviderError | SandboxGoneError | LinkDroppedError
      > => {
        if ("out" in frame) {
          return Effect.succeed({
            _tag: "Stdout",
            bytes: new Uint8Array(Buffer.from(frame.out, "base64")),
          });
        }
        if ("err" in frame) {
          return Effect.succeed({
            _tag: "Stderr",
            bytes: new Uint8Array(Buffer.from(frame.err, "base64")),
          });
        }
        if ("exit" in frame) {
          return Effect.succeed(
            frame.kills === undefined
              ? { _tag: "Exit", code: frame.exit }
              : {
                  _tag: "Exit",
                  code: frame.exit,
                  kills: { before: frame.kills[0], after: frame.kills[1] },
                },
          );
        }
        if ("gone" in frame) {
          return Effect.fail(new SandboxGoneError({ id: frame.gone }));
        }
        if ("dropped" in frame) {
          return Effect.fail(new LinkDroppedError({ reason: frame.dropped }));
        }
        return Effect.fail(
          new ProviderError({
            provider,
            reason:
              "fail" in frame
                ? frame.fail
                : "the Keeper sent Sandbox info for a command",
          }),
        );
      },
    ),
  );

// The Sandbox info the Keeper sends for an info request. A Keeper that
// cannot read the request answers "bad request", the BadRequestError's
// text, so that reply fails as one. The socket goes once it is read.
export const readInfo = Effect.fn("protocol.readInfo")(function* (
  socket: Socket,
  provider: string,
) {
  // The reader never ends before a last frame, so an empty reply counts as
  // a close.
  const reply = yield* readReplies(socket, provider).pipe(
    Stream.runHead,
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(new KeeperLostError({})),
        onSome: (frame) => Effect.succeed(frame),
      }),
    ),
  );
  if ("info" in reply) {
    return reply.info;
  }
  if ("fail" in reply && reply.fail === "bad request") {
    return yield* new BadRequestError();
  }
  return yield* new ProviderError({
    provider,
    reason: "fail" in reply ? reply.fail : "the Keeper sent no Sandbox info",
  });
});

const eventFrame = (event: ExecEvent): ReplyFrame => {
  switch (event._tag) {
    case "Stdout":
      return { out: Buffer.from(event.bytes).toString("base64") };
    case "Stderr":
      return { err: Buffer.from(event.bytes).toString("base64") };
    case "Exit":
      return event.kills === undefined
        ? { exit: event.code }
        : {
            exit: event.code,
            kills: [event.kills.before, event.kills.after],
          };
  }
};

// Sends one event of a command to the Caller.
export const sendEvent = Effect.fn("protocol.sendEvent")(
  (socket: Socket, provider: string, event: ExecEvent) =>
    writeFrame(socket, provider, eventFrame(event)),
);

// Sends the error that ended a request. The client wraps a fail text in its
// own ProviderError, so a ProviderError sends only its reason.
export const sendFailure = Effect.fn("protocol.sendFailure")(
  (socket: Socket, provider: string, error: unknown) =>
    writeFrame(
      socket,
      provider,
      error instanceof SandboxGoneError
        ? { gone: error.id }
        : error instanceof LinkDroppedError
          ? { dropped: error.reason }
          : {
              fail:
                error instanceof ProviderError
                  ? error.reason
                  : causeText(error),
            },
    ),
);

// Sends the Sandbox info the Keeper read at connect.
export const sendInfo = Effect.fn("protocol.sendInfo")(
  (socket: Socket, provider: string, info: SandboxInfo) =>
    writeFrame(socket, provider, encodeReply({ info })),
);

const requestOf = (frame: RequestFrame): KeeperRequest =>
  "info" in frame
    ? { _tag: "Info" }
    : { _tag: "Exec", argv: frame.exec, stdin: frame.stdin === true };

const callerInputOf = (frame: InputFrame): CallerInput =>
  "in" in frame
    ? { _tag: "Stdin", bytes: new Uint8Array(Buffer.from(frame.in, "base64")) }
    : "end" in frame
      ? { _tag: "End" }
      : { _tag: "GiveUp" };

// Reads the Caller's lines on the Keeper side. The Keeper pauses the socket
// while it handles the lines in hand, so stdin keeps its backpressure: it
// adds each chunk it gets and takes whole lines out until none is left.
export const callerReader = () => {
  let pending = "";
  let requestRead = false;
  return {
    add: (chunk: Buffer) => {
      pending += chunk.toString("utf8");
    },
    next: (): CallerMessage | undefined => {
      const newline = pending.indexOf("\n");
      if (newline === -1) {
        return undefined;
      }
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      if (!requestRead) {
        requestRead = true;
        return Option.match(decodeRequestLine(line), {
          onNone: (): CallerMessage => ({ _tag: "BadRequest" }),
          onSome: (frame): CallerMessage => ({
            _tag: "Request",
            request: requestOf(frame),
          }),
        });
      }
      return Option.match(decodeInputLine(line), {
        onNone: (): CallerMessage => ({ _tag: "BadInput" }),
        onSome: (frame): CallerMessage => ({
          _tag: "Input",
          input: callerInputOf(frame),
        }),
      });
    },
  };
};
