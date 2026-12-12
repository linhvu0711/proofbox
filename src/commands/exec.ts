import { Effect, Stream } from "effect";
import { CliOutput } from "../cli-output.ts";
import { holdSandbox } from "../held-sandbox.ts";
import { KeeperClient } from "../keeper/keeper-client.ts";
import type { MemoryKills } from "../provider.ts";
import { withSandboxEnv } from "../sandbox-file.ts";
import { OUT_OF_MEMORY_EXIT, outOfMemoryMessage } from "../size.ts";

export const execInSandbox = Effect.fn("exec.execInSandbox")(function* (
  rawId: string,
  argv: ReadonlyArray<string>,
) {
  const held = yield* holdSandbox(rawId);
  const output = yield* CliOutput;
  const keeper = yield* KeeperClient;
  // The Keeper pushes the Deadline and reads the memory-kill counts in the
  // command's own call (ADR 0015).
  const events = yield* keeper.exec(held.id, withSandboxEnv(held.files, argv));
  let exitCode: number | undefined;
  let kills: MemoryKills | undefined;
  yield* events.pipe(
    Stream.runForEach((event) => {
      switch (event._tag) {
        case "Stdout":
          return output.out(event.bytes);
        case "Stderr":
          return output.err(event.bytes);
        case "Exit":
          exitCode = event.code;
          kills = event.kills;
          return output.setExitCode(event.code);
      }
    }),
  );
  // On Linux the kill count is container-wide, so a new kill plus a clean
  // exit means the command hid an OOM child (e.g. an early pipeline
  // stage). On a Mac it is host-wide and takes in other apps, so only a
  // command that was itself killed (137) counts.
  const killed =
    exitCode === 137 || (exitCode === 0 && held.info.os !== "macos");
  if (kills !== undefined && kills.after > kills.before && killed) {
    const offered = held.provider.offers[held.info.os]?.sizes ?? "any";
    yield* output.err(`${outOfMemoryMessage(held.info.size, offered)}\n`);
    yield* output.setExitCode(OUT_OF_MEMORY_EXIT);
  }
}, Effect.scoped);
