import { FileSystem } from "@effect/platform";
import { Clock, Effect, Option, Ref } from "effect";
import { CliOutput } from "../cli-output.ts";
import {
  idleDefault,
  MAX_LIFE_DEFAULT,
  parseSpan,
  withDeadlinePush,
} from "../deadline.ts";
import {
  causeText,
  isSystemError,
  keptSandbox,
  localFailure,
  MissingCapabilityError,
  platformReason,
  SetupEnvClashError,
  SetupNeedsWorkError,
  SetupScriptMissingError,
  SizeNotOfferedError,
} from "../errors.ts";
import { fingerprint } from "../fingerprint.ts";
import { formatClock } from "../format-time.ts";
import { KeeperClient } from "../keeper/keeper-client.ts";
import { withCreateMark } from "../local-sandboxes.ts";
import { Progress } from "../progress.ts";
import {
  lacksFeature,
  liveViewOn,
  loadProvider,
  type Os,
  type SandboxRef,
} from "../provider.ts";
import { providerForOs } from "../provider-config.ts";
import { sandboxFiles } from "../sandbox-file.ts";
import { formatSandboxId } from "../sandbox-id.ts";
import { readSecretsFile, sendSecrets } from "../secrets.ts";
import { setupEnvNames } from "../setup-env.ts";
import { runSetupScript } from "../setup-script.ts";
import { formatSize, parseSize } from "../size.ts";
import { MAX_SIZE_DEFAULT } from "../upload/max-size.ts";
import { readWorkFolder, sendWorkFolder } from "./upload.ts";

export const createSandbox = Effect.fn("create.createSandbox")(
  function* (options: {
    readonly os: Os;
    readonly provider?: string | undefined;
    readonly idle?: string | undefined;
    readonly maxLife?: string | undefined;
    readonly work?: string | undefined;
    readonly setup?: string | undefined;
    readonly secretsFile?: string | undefined;
    readonly maxSize?: number | undefined;
    readonly size?: string | undefined;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const provider = yield* loadProvider(
      options.provider ?? (yield* providerForOs(options.os)),
    );
    const offer = provider.offers[options.os];
    if (offer === undefined) {
      return yield* new MissingCapabilityError({
        provider: provider.name,
        capability: `os:${options.os}`,
        outcome: "nothing was created",
      });
    }
    if (options.secretsFile !== undefined && !offer.features.has("secrets")) {
      return yield* lacksFeature(
        provider,
        options.os,
        "secrets",
        "nothing was created",
      );
    }
    const idle =
      options.idle === undefined
        ? idleDefault(options.os)
        : yield* parseSpan("idle", options.idle);
    const maxLife =
      options.maxLife === undefined
        ? MAX_LIFE_DEFAULT
        : yield* parseSpan("max-life", options.maxLife);
    const setupPath = options.setup;
    if (setupPath !== undefined && options.work === undefined) {
      return yield* new SetupNeedsWorkError();
    }
    const script =
      setupPath === undefined
        ? undefined
        : yield* fs
            .readFile(setupPath)
            .pipe(
              Effect.catchAll((error) =>
                Effect.fail(
                  isSystemError(error, "NotFound")
                    ? new SetupScriptMissingError({ path: setupPath })
                    : localFailure(platformReason(error)),
                ),
              ),
            );
    const workLimit = options.maxSize ?? MAX_SIZE_DEFAULT;
    const secrets =
      options.secretsFile === undefined
        ? undefined
        : yield* readSecretsFile(options.secretsFile);
    const files =
      options.work === undefined
        ? undefined
        : yield* readWorkFolder(options.work, workLimit);
    const size =
      options.size === undefined ? undefined : yield* parseSize(options.size);
    if (size !== undefined && offer.sizes !== "any") {
      const offered = offer.sizes.some(
        (listed) => listed.cpu === size.cpu && listed.ramGb === size.ramGb,
      );
      if (!offered) {
        return yield* new SizeNotOfferedError({
          provider: provider.name,
          size: formatSize(size),
          offered: offer.sizes.map(formatSize),
        });
      }
    }
    const snapshots = offer.features.has("snapshot")
      ? provider.snapshots
      : undefined;
    const fp =
      script === undefined || files === undefined || snapshots === undefined
        ? undefined
        : fingerprint({
            baseVersion: yield* snapshots.baseVersion,
            script,
            files,
          });
    const keeper = yield* KeeperClient;
    const earlyKeeper = yield* Ref.make(Option.none<string>());
    // A failed early start leaves the Keeper to start after the create.
    const startKeeper = (ref: SandboxRef, giveUpAt: Date) => {
      const early = formatSandboxId({
        provider: provider.idPrefix,
        region: ref.region,
        name: ref.name,
      });
      return keeper
        .startEarly(early, giveUpAt)
        .pipe(
          Effect.zipRight(Ref.set(earlyKeeper, Option.some(early))),
          Effect.ignore,
        );
    };
    // The mark goes once the Max life file is there for logout to find.
    const info = yield* withCreateMark(
      provider,
      provider.create({
        os: options.os,
        idle,
        maxLife,
        size,
        snapshot: fp,
        startKeeper,
      }),
    ).pipe(
      Effect.onError(() =>
        Ref.get(earlyKeeper).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.void,
              onSome: (early) => Effect.ignore(keeper.stop(early)),
            }),
          ),
        ),
      ),
    );
    const sandbox = { name: info.name, region: info.region };
    // A Sandbox that started from the Snapshot already has the Setup
    // script's work in it.
    const reused = fp !== undefined && info.snapshot === fp;
    const output = yield* CliOutput;
    const id = formatSandboxId({
      provider: provider.idPrefix,
      region: info.region,
      name: info.name,
    });
    const progress = yield* Progress;
    yield* progress
      .step("starting Keeper", keeper.start(id))
      .pipe(
        Effect.catchAll(() =>
          keeper.warnNotStarted(
            "Keeper did not start; commands still work, only slower",
          ),
        ),
      );
    // A failed upload or Setup script must not leave the made Sandbox
    // behind: this deletes it when a step fails with an error, and says so
    // when the delete fails too.
    yield* Effect.gen(function* () {
      if (options.work !== undefined && files !== undefined) {
        yield* sendWorkFolder(id, options.work, files, workLimit);
      }
      if (reused) {
        yield* progress.note(`Snapshot reused, Fingerprint ${fp}`);
      } else if (script !== undefined) {
        yield* runSetupScript(id, script);
      }
      // A Secret must not hide a Setup env value (ADR 0023). The check runs
      // before the Snapshot save, so a clash saves no Snapshot.
      if (secrets !== undefined && options.secretsFile !== undefined) {
        const names = yield* setupEnvNames(
          id,
          sandboxFiles(provider, info.name, options.os),
        );
        const clash = secrets.find((secret) => names.includes(secret.name));
        if (clash !== undefined) {
          return yield* new SetupEnvClashError({
            name: clash.name,
            path: options.secretsFile,
          });
        }
      }
      // The Snapshot is saved before the Secrets go in, so it holds none.
      // The Snapshot save goes through the Provider, not the Keeper, so it
      // pushes the Deadline itself (ADR 0029).
      if (!reused && fp !== undefined && snapshots !== undefined) {
        // A Snapshot only saves time later; a failed save must not fail
        // the create.
        yield* progress
          .step(
            "saving the Snapshot",
            withDeadlinePush(
              provider,
              sandbox,
              info,
            )(snapshots.save(sandbox, fp)),
          )
          .pipe(
            Effect.zipRight(progress.note(`Snapshot saved, Fingerprint ${fp}`)),
            Effect.catchAll((error) =>
              progress.warn(
                `could not save the Snapshot (${causeText(error)}); the next create runs the Setup script again`,
              ),
            ),
          );
      }
      if (secrets !== undefined) {
        yield* sendSecrets(id, secrets);
      }
    }).pipe(
      Effect.catchAll((error) =>
        Effect.gen(function* () {
          const deleted = yield* provider.delete(sandbox).pipe(
            Effect.as(true),
            Effect.catchAll((failure) =>
              output
                .err(
                  `Could not delete Sandbox ${id}: ${causeText(failure)}. It may still run until its Deadline. Run: proofbox delete ${id}\n`,
                )
                .pipe(Effect.as(false)),
            ),
          );
          // A stop that fails needs no word: the Keeper's gone-watch ends
          // it once the Sandbox goes.
          yield* Effect.ignore(keeper.stop(id));
          return yield* Effect.fail(deleted ? error : keptSandbox(error));
        }),
      ),
    );
    yield* output.out(`${id}\n`);
    yield* progress.hint(`run a command: proofbox exec ${id} -- <command>`);
    if (liveViewOn(provider, options.os) !== undefined) {
      yield* progress.hint(`watch the screen: proofbox live ${id}`);
    }
    yield* progress.hint(`delete it: proofbox delete ${id}`);
    // The steps above push the Deadline past info.deadline, so the time it
    // ends if idle is the one the Provider holds now. A failed read leaves
    // out only that time.
    const now = new Date(yield* Clock.currentTimeMillis);
    const latest = formatClock(info.maxLifeAt, now);
    yield* progress.hint(
      provider.get(sandbox).pipe(
        Effect.option,
        Effect.map((current) =>
          Option.match(current, {
            onNone: () => `ends at ${latest} at the latest`,
            onSome: (held) =>
              `ends at ${formatClock(held.deadline, now)} if idle, at ${latest} at the latest`,
          }),
        ),
      ),
    );
  },
  Effect.scoped,
);
