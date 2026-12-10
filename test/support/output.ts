import { Chunk, Context, Effect, Layer, Ref, SubscriptionRef } from "effect";
import { CliOutput } from "../../src/cli-output.ts";

// What a test layer's CliOutput wrote, one entry per write. A test that
// waits for a write reads `changes`.
export class CapturedOutput extends Context.Tag("proofbox/CapturedOutput")<
  CapturedOutput,
  {
    readonly out: SubscriptionRef.SubscriptionRef<Chunk.Chunk<string>>;
    readonly err: SubscriptionRef.SubscriptionRef<Chunk.Chunk<string>>;
  }
>() {}

const decoder = new TextDecoder();
const asText = (data: string | Uint8Array) =>
  typeof data === "string" ? data : decoder.decode(data);

const capturing = (terminal: CliOutput["terminal"]) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const out = yield* SubscriptionRef.make(Chunk.empty<string>());
      const err = yield* SubscriptionRef.make(Chunk.empty<string>());
      const exitCode = yield* Ref.make(0);
      return Context.make(
        CliOutput,
        new CliOutput({
          terminal,
          out: (data) =>
            SubscriptionRef.update(out, Chunk.append(asText(data))),
          err: (data) =>
            SubscriptionRef.update(err, Chunk.append(asText(data))),
          setExitCode: (code) => Ref.set(exitCode, code),
          exitCode: Ref.get(exitCode),
        }),
      ).pipe(Context.add(CapturedOutput, { out, err }));
    }),
  );

// A CliOutput with no terminal that keeps every write for the test to read.
export const testOutput = capturing({
  // biome-ignore lint/style/useNamingConvention: matches Node's terminal fact.
  isTTY: false,
  columns: Effect.succeed(0),
});

// The same, on a terminal of the given width.
export const testTerminalOutput = (columns: number | Effect.Effect<number>) =>
  capturing({
    // biome-ignore lint/style/useNamingConvention: matches Node's terminal fact.
    isTTY: true,
    columns: typeof columns === "number" ? Effect.succeed(columns) : columns,
  });
