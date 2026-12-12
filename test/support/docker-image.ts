import { CommandExecutor } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { CliOutput } from "../../src/cli-output.ts";
import { ensureBaseImage } from "../../src/docker/base-image.ts";
import {
  localDockerHost,
  makeDockerClient,
} from "../../src/docker/docker-client.ts";
import { Progress } from "../../src/progress.ts";

export default async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const executor = yield* CommandExecutor.CommandExecutor;
      const client = makeDockerClient(executor, localDockerHost(executor));
      yield* ensureBaseImage(client, { registry: false });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeContext.layer,
          CliOutput.Default,
          Progress.Default.pipe(Layer.provide(CliOutput.Default)),
        ),
      ),
    ),
  );
};
