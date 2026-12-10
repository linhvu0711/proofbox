import { NodeContext, NodeRuntime } from "@effect/platform-node";
import { Duration, Effect } from "effect";
import { hostJob } from "./host-job.ts";
import { pushHostLife } from "./host-life.ts";

hostJob(({ region, instanceId, value: seconds, api }) =>
  pushHostLife(api, { name: instanceId, region }, Duration.seconds(seconds)),
).pipe(Effect.provide(NodeContext.layer), NodeRuntime.runMain);
