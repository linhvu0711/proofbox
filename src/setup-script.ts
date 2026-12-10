import { Data, Effect, Option, Ref, Stream } from "effect";
import { CliOutput } from "./cli-output.ts";
import { withDeadlinePush } from "./deadline.ts";
import { SetupScriptFailedError, UploadFailedError } from "./errors.ts";
import { KeeperClient } from "./keeper/keeper-client.ts";
import { Progress } from "./progress.ts";
import { Providers } from "./provider.ts";
import { sandboxFiles, writeSandboxFile } from "./sandbox-file.ts";
import { resolveSandboxId } from "./sandbox-id.ts";
import { keepSetupEnv, withProofboxEnv } from "./setup-env.ts";

const KEEP_LINES = 50;
const MAX_LINE = 65_536;

class SetupScriptExit extends Data.TaggedError("SetupScriptExit")<{
  readonly code: number;
  readonly lines: ReadonlyArray<string>;
}> {}

export const runSetupScript = Effect.fn("setupScript.runSetupScript")(
  function* (rawId: string, script: Uint8Array) {
    const providers = yield* Providers;
    const id = yield* resolveSandboxId(rawId, providers);
    const provider = id.provider;
    const info = yield* provider.get(id);
    const progress = yield* Progress;
    const keeper = yield* KeeperClient;
    const files = sandboxFiles(provider, id.name, info.os);
    const setupPath = files.setupScript;
    yield* progress
      .step(
        "running Setup script",
        withDeadlinePush(
          provider,
          id,
          info,
        )(
          Effect.gen(function* () {
            const writeCode = yield* writeSandboxFile(
              rawId,
              setupPath,
              script,
              {
                executable: true,
              },
            );
            if (writeCode !== 0) {
              return yield* new UploadFailedError({
                id: rawId,
                command: "sh",
                code: writeCode,
              });
            }
            const ran = yield* keeper.exec(
              rawId,
              withProofboxEnv(files, [setupPath]),
            );
            const exitCode = yield* Ref.make(0);
            // Each kept line is cut to its tail: that is all "last 50 lines"
            // needs.
            const lines = yield* ran.pipe(
              Stream.tap((event) =>
                event._tag === "Exit"
                  ? Ref.set(exitCode, event.code)
                  : Effect.void,
              ),
              Stream.filterMap((event) =>
                event._tag === "Exit"
                  ? Option.none()
                  : Option.some(event.bytes),
              ),
              Stream.decodeText(),
              Stream.splitLines,
              Stream.runFold([] as ReadonlyArray<string>, (kept, line) =>
                [...kept, `${line.slice(-MAX_LINE)}\n`].slice(-KEEP_LINES),
              ),
            );
            const code = yield* Ref.get(exitCode);
            if (code !== 0) return yield* new SetupScriptExit({ code, lines });
            yield* keepSetupEnv(rawId, files);
          }),
        ),
      )
      .pipe(
        Effect.catchTag("SetupScriptExit", (result) =>
          Effect.gen(function* () {
            const output = yield* CliOutput;
            for (const line of result.lines) {
              yield* output.err(line);
            }
            return yield* new SetupScriptFailedError({ code: result.code });
          }),
        ),
      );
  },
);
