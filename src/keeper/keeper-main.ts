import { NodeContext, NodeRuntime } from "@effect/platform-node";
import { Effect, Layer, Option, Schema } from "effect";
import { ProvidersLive } from "../provider-registry.ts";
import { runKeeper } from "./keeper.ts";

const id = process.argv[2];
// An early Keeper's give-up time, in epoch ms.
const giveUpAt = Schema.decodeUnknownOption(Schema.NumberFromString)(
  process.argv[3],
).pipe(Option.map((ms) => new Date(ms)));

(id === undefined
  ? Effect.void
  : runKeeper(id, Option.getOrUndefined(giveUpAt))
).pipe(
  Effect.provide(
    Layer.mergeAll(
      NodeContext.layer,
      ProvidersLive.pipe(Layer.provide(NodeContext.layer)),
    ),
  ),
  NodeRuntime.runMain,
);
