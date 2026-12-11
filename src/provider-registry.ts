import { CommandExecutor, FileSystem } from "@effect/platform";
import { Effect, Layer, Option } from "effect";
import { causeText, ProviderError } from "./errors.ts";
import type { Link } from "./namespace/ssh-link.ts";
import { type ProviderEntry, Providers } from "./provider.ts";
import { spawnDetached } from "./spawn-detached.ts";

// Each Provider's code, and the libraries it needs, loads only when a
// command first asks for that Provider.
const importFor = Effect.fn("providerRegistry.importFor")(
  <A>(provider: string, load: () => Promise<A>) =>
    Effect.tryPromise({
      try: load,
      catch: (cause) =>
        new ProviderError({ provider, reason: causeText(cause) }),
    }),
);

export const ProvidersLive = Layer.effect(
  Providers,
  Effect.gen(function* () {
    const executor = yield* CommandExecutor.CommandExecutor;
    const fs = yield* FileSystem.FileSystem;
    const docker = yield* Effect.cached(
      importFor("docker", () =>
        Promise.all([
          import("./docker/docker-client.ts"),
          import("./docker/docker-provider.ts"),
        ]),
      ).pipe(
        Effect.map(([client, provider]) =>
          provider.makeDockerProvider({
            client: client.makeDockerClient(
              executor,
              client.localDockerHost(executor),
            ),
            fs,
          }),
        ),
      ),
    );
    const namespace = yield* Effect.cached(
      importFor("namespace", () =>
        Promise.all([
          import("./docker/docker-client.ts"),
          import("./namespace/namespace-api.ts"),
          import("./namespace/namespace-login.ts"),
          import("./namespace/namespace-provider.ts"),
          import("./namespace/ssh-link.ts"),
          import("./namespace/linux-host.ts"),
          import("./namespace/mac-host.ts"),
          import("./namespace/link-docker.ts"),
        ]),
      ).pipe(
        Effect.map(
          ([
            client,
            api,
            login,
            provider,
            link,
            linuxHost,
            macHost,
            linkDocker,
          ]) => {
            const namespaceLogin = login.makeNamespaceLogin(fs);
            const namespaceApi = api.makeNamespaceApi({
              login: namespaceLogin,
            });
            const openLink = link.makeOpenLink(namespaceApi, executor, fs);
            const dockerFor = (sandbox: Link) =>
              client.makeDockerClient(
                executor,
                linkDocker.linkDockerHost(sandbox),
              );
            return provider.makeNamespaceProvider({
              api: namespaceApi,
              executor,
              login: namespaceLogin,
              openLink,
              forward: link.makeSshForward(namespaceApi, executor, fs),
              fs,
              spawnDetached,
              hosts: {
                linux: linuxHost.makeLinuxHost({
                  api: namespaceApi,
                  fs,
                  dockerFor,
                }),
                macos: macHost.makeMacHost({ fs }),
              },
            });
          },
        ),
      ),
    );
    const providers = new Map<string, ProviderEntry>([
      ["docker", { name: "docker", idPrefix: "docker", load: docker }],
      ["namespace", { name: "namespace", idPrefix: "ns", load: namespace }],
    ]);
    // The fake decides from its own settings whether it is on. The import is
    // of our own bundled module, so a failure cannot happen.
    const fake = yield* importFor(
      "fake",
      () => import("./fake/fake-entry.ts"),
    ).pipe(
      Effect.orDie,
      Effect.flatMap((module) => module.fakeEntry(fs)),
    );
    if (Option.isSome(fake)) {
      providers.set("fake", fake.value);
    }
    return providers;
  }),
);
