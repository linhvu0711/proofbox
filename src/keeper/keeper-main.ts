import { NodeContext, NodeRuntime } from "@effect/platform-node";
import { Cause, Console, Data, Effect, Layer, Option, Schema } from "effect";
import { ProvidersLive } from "../provider-registry.ts";
import { runKeeper } from "./keeper.ts";

// proofbox always passes the id (keeper-client.ts keeperArg), so only a run
// by hand gets here without one.
class KeeperIdMissingError extends Data.TaggedError("KeeperIdMissingError") {
  get message() {
    return "keeper-main needs a Sandbox id: keeper-main <id> [<give-up epoch ms>]";
  }
}

const id = process.argv[2];
// An early Keeper's give-up time, in epoch ms.
const giveUpAt = Schema.decodeUnknownOption(Schema.NumberFromString)(
  process.argv[3],
).pipe(Option.map((ms) => new Date(ms)));

Effect.gen(function* () {
  if (id === undefined) {
    return yield* new KeeperIdMissingError();
  }
  yield* runKeeper(id, Option.getOrUndefined(giveUpAt));
}).pipe(
  Effect.provide(
    Layer.mergeAll(
      NodeContext.layer,
      ProvidersLive.pipe(Layer.provide(NodeContext.layer)),
    ),
  ),
  // runMain's own report goes to stdout; a failure belongs on stderr.
  Effect.tapErrorCause((cause) =>
    Cause.isInterruptedOnly(cause)
      ? Effect.void
      : Console.error(Cause.pretty(cause)),
  ),
  (program) => NodeRuntime.runMain(program, { disableErrorReporting: true }),
);
