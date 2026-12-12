import { NodeContext, NodeRuntime } from "@effect/platform-node";
import { Effect } from "effect";
import { hostJob } from "./host-job.ts";

hostJob(({ ref, value, life }) =>
  life.expire(ref, new Date(value * 1000)),
).pipe(Effect.provide(NodeContext.layer), NodeRuntime.runMain);
