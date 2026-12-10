import { join } from "node:path";
import { FileSystem } from "@effect/platform";
import { Clock, Duration, Effect, Option, Schedule } from "effect";
import { parseDeadline } from "../deadline.ts";
import { causeText, ProviderError } from "../errors.ts";

const fail = (reason: string) =>
  new ProviderError({ provider: "fake", reason });

const readDeadline = Effect.fn("watch.readDeadline")(function* (
  root: string,
  name: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs
    .readFileString(join(root, name, "deadline"))
    .pipe(Effect.mapError((error) => fail(causeText(error))));
  const deadline = parseDeadline(text);
  if (Option.isNone(deadline)) {
    return yield* fail("could not read the Deadline");
  }
  return deadline.value;
});

// A partial rm can remove the Deadline file first, so retry the delete
// itself instead of reading the Deadline again.
const deleteSandbox = Effect.fn("watch.deleteSandbox")(function* (
  root: string,
  name: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.remove(join(root, name), { recursive: true, force: true }).pipe(
    Effect.mapError((error) => fail(causeText(error))),
    Effect.retry(Schedule.spaced(Duration.seconds(1))),
  );
});

// The watch loop stays inside one call, so a long-lived Sandbox keeps one
// span open instead of one more each second.
export const watchSandbox = Effect.fn("watch.watchSandbox")(function* (
  root: string,
  name: string,
) {
  const fs = yield* FileSystem.FileSystem;
  // Any error reads as "not there", as `existsSync` does.
  while (
    yield* fs.exists(join(root, name)).pipe(Effect.orElseSucceed(() => false))
  ) {
    const deadline = yield* readDeadline(root, name).pipe(Effect.option);
    if (deadline._tag === "None") {
      // A Deadline file not yet written whole reads as no Deadline; retry
      // instead of stopping the watcher.
      yield* Effect.sleep(Duration.seconds(1));
      continue;
    }
    const now = yield* Clock.currentTimeMillis;
    const remaining = deadline.value.getTime() - now;
    if (remaining <= 0) {
      yield* deleteSandbox(root, name);
      return;
    }
    yield* Effect.sleep(
      Duration.millis(
        Math.min(remaining, Duration.toMillis(Duration.seconds(1))),
      ),
    );
  }
});
