import { type Duration, Effect } from "effect";
import { makeFakeProvider } from "../../src/fake/fake-provider.ts";
import { Progress } from "../../src/progress.ts";
import type { Provider, ProviderEntry } from "../../src/provider.ts";
import { noProgress } from "./layers.ts";
import { nodeFs } from "./node-fs.ts";

// The entry for a Provider that is already built.
export const providerEntry = (provider: Provider): ProviderEntry => ({
  name: provider.name,
  idPrefix: provider.idPrefix,
  load: Effect.succeed(provider),
});

// A fake Provider over `root` and a linux Sandbox it made now, with no
// Progress shown.
export const fakeSandbox = Effect.fn("providers.fakeSandbox")(function* (
  root: string,
  idle: Duration.Duration,
  maxLife: Duration.Duration,
) {
  const fake = makeFakeProvider({ fs: nodeFs, root, watch: "none" });
  const info = yield* fake
    .create({ os: "linux", idle, maxLife })
    .pipe(Effect.provideService(Progress, noProgress));
  return { fake, info };
});
