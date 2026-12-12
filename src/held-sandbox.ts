import { Effect } from "effect";
import { KeeperClient } from "./keeper/keeper-client.ts";
import { type Provider, Providers, type SandboxInfo } from "./provider.ts";
import { type SandboxFiles, sandboxFiles } from "./sandbox-file.ts";
import { formatSandboxId, resolveSandboxId } from "./sandbox-id.ts";

// A Sandbox a command holds: its id, its Provider, its info as read once,
// and where proofbox keeps its own files in it. Every create step takes
// one, so no step reads the Sandbox again.
export interface HeldSandbox {
  readonly id: string;
  readonly provider: Provider;
  readonly info: SandboxInfo;
  readonly files: SandboxFiles;
}

export const heldSandbox = (
  provider: Provider,
  info: SandboxInfo,
): HeldSandbox => ({
  id: formatSandboxId({
    provider: provider.idPrefix,
    region: info.region,
    name: info.name,
  }),
  provider,
  info,
  files: sandboxFiles(provider, info.name, info.os),
});

// The info comes through the Keeper; with no Keeper the client reads it
// from the Provider.
export const holdSandbox = Effect.fn("heldSandbox.holdSandbox")(function* (
  rawId: string,
) {
  const id = yield* resolveSandboxId(rawId, yield* Providers);
  const info = yield* (yield* KeeperClient).info(rawId);
  return heldSandbox(id.provider, info);
});
