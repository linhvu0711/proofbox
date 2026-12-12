import { Duration, Effect } from "effect";
import { CliOutput } from "../cli-output.ts";
import { deadlinePush, pushLoop } from "../deadline.ts";
import { Progress } from "../progress.ts";
import { lacksFeature, liveViewOn, Providers } from "../provider.ts";
import { resolveSandboxId } from "../sandbox-id.ts";

export const openLive = Effect.fn("live.openLive")(function* (
  rawId: string,
  options: { readonly json: boolean },
) {
  const providers = yield* Providers;
  const id = yield* resolveSandboxId(rawId, providers);
  const provider = id.provider;
  const info = yield* provider.get(id);
  const liveView = liveViewOn(provider, info.os);
  if (liveView === undefined) {
    return yield* lacksFeature(
      provider,
      info.os,
      "live-view",
      "no Live view was opened",
    );
  }
  const output = yield* CliOutput;
  const idle = Duration.seconds(info.idleSeconds);
  const push = deadlinePush(provider, id, info);
  // Live setup holds the link for a while; push the Deadline first.
  yield* push;
  const view = yield* liveView(id);
  // Setup pushes nothing, and the push loop waits one interval before its
  // first push, so push again now that setup is done.
  yield* push;
  yield* output.out(
    options.json
      ? `${JSON.stringify({ address: view.address, password: view.password })}\n`
      : `${view.address}\npassword ${view.password}\n`,
  );
  const progress = yield* Progress;
  yield* progress.note("Live view open; press Ctrl-C to close");
  // The Live view stays open until Ctrl-C interrupts the loop or the
  // port-forward dies — a dead forward means the address is useless.
  yield* Effect.raceFirst(pushLoop(push, idle), view.gone);
}, Effect.scoped);
