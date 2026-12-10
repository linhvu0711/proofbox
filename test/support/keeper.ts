import { NodeContext } from "@effect/platform-node";
import { Deferred, Effect, Fiber, Layer, TestServices } from "effect";
import { runKeeper } from "../../src/keeper/keeper.ts";
import { KeeperClient } from "../../src/keeper/keeper-client.ts";
import { Progress } from "../../src/progress.ts";
import {
  type Provider,
  type ProviderEntry,
  Providers,
} from "../../src/provider.ts";
import { testOutput } from "./output.ts";
import { providerEntry } from "./providers.ts";

// The layers a command needs to reach the Keeper of a Sandbox of
// `provider`: the CLI side, with that one Provider, so a test can count
// what the CLI asks of it.
export const keeperClientLayers = (provider: Provider) =>
  KeeperClient.Default.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Progress.Default.pipe(Layer.provideMerge(testOutput)),
        Layer.succeed(
          Providers,
          new Map<string, ProviderEntry>([
            [provider.name, providerEntry(provider)],
          ]),
        ),
        NodeContext.layer,
      ),
    ),
  );

// Runs the Keeper of Sandbox `id` in this process, in the test's scope,
// and waits until its socket listens. Gives the layers of
// `keeperClientLayers`. Needs PROOFBOX_RUNTIME_DIR in the config.
export const startKeeper = Effect.fn("keeper.startKeeper")(function* (
  id: string,
  provider: Provider,
) {
  const providers = Layer.succeed(
    Providers,
    new Map<string, ProviderEntry>([[provider.name, providerEntry(provider)]]),
  );
  const listening = yield* Deferred.make<void>();
  const keeper = yield* Effect.forkScoped(
    runKeeper(id, undefined, listening).pipe(
      Effect.provide(Layer.merge(providers, NodeContext.layer)),
    ),
  );
  yield* Effect.raceFirst(
    Deferred.await(listening),
    Fiber.join(keeper).pipe(
      Effect.zipRight(Effect.die("the Keeper ended before it listened")),
    ),
  );
  return keeperClientLayers(provider);
});

// Waits, on the real clock, until `check` holds or about 5 s pass.
export const eventually = (check: Effect.Effect<boolean>) =>
  Effect.gen(function* () {
    for (let i = 0; i < 250 && !(yield* check); i++) {
      yield* TestServices.provideLive(Effect.sleep("20 millis"));
    }
  });
