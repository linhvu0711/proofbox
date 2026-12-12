import { NodeContext, NodeRuntime } from "@effect/platform-node";
import { Duration, Effect } from "effect";
import { hostJob } from "./host-job.ts";

hostJob(({ ref, value, life }) => life.push(ref, Duration.seconds(value))).pipe(
  Effect.provide(NodeContext.layer),
  NodeRuntime.runMain,
);
