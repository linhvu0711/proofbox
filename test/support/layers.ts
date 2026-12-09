import { NodeContext } from "@effect/platform-node";
import { type ConfigError, Effect, Layer } from "effect";
import type { CliOutput } from "../../src/cli-output.ts";
import { KeeperClient } from "../../src/keeper/keeper-client.ts";
import { Progress } from "../../src/progress.ts";
import {
  type Provider,
  type ProviderEntry,
  Providers,
} from "../../src/provider.ts";
import { Style } from "../../src/style.ts";
import { type CapturedOutput, testOutput } from "./output.ts";
import { providerEntry } from "./providers.ts";

// A Progress that shows nothing and starts no heartbeat: the real one
// leaves a sleeping fiber that races TestClock.adjust and steps the clock
// in 15-second hops.
export const noProgress = new Progress({
  step: (_label, effect) => effect,
  warn: () => Effect.void,
  note: () => Effect.void,
  done: () => Effect.void,
  hint: () => Effect.void,
});

// The services a command needs in this process, on `provider` alone:
// captured output, the direct Keeper client, Style, and a silent Progress.
// `output` and `progress` swap in a terminal, or the real or a recording
// Progress; `Progress.Default` reads config, so it can fail with a
// ConfigError.
export const testLayers = (
  provider: Provider,
  options: {
    readonly output?: Layer.Layer<CliOutput | CapturedOutput>;
    readonly progress?: Layer.Layer<
      Progress,
      ConfigError.ConfigError,
      CliOutput
    >;
  } = {},
) => {
  const output = options.output ?? testOutput;
  const providers = Layer.succeed(
    Providers,
    new Map<string, ProviderEntry>([[provider.name, providerEntry(provider)]]),
  );
  return Layer.mergeAll(
    NodeContext.layer,
    output,
    providers,
    KeeperClient.Direct.pipe(Layer.provide(providers)),
    (options.progress ?? Layer.succeed(Progress, noProgress)).pipe(
      Layer.provide(output),
    ),
    Style.Default.pipe(Layer.provide(output)),
  );
};
