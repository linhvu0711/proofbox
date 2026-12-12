import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSystem } from "@effect/platform";
import { Config, Effect } from "effect";
import { causeText, ProviderError, platformReason } from "../errors.ts";
import { fileStem } from "../sandbox-id.ts";

export interface KeeperPaths {
  readonly dir: string;
  readonly socket: string;
  readonly pid: string;
  // Held by a Keeper from its socket check until it listens.
  readonly startLock: string;
  readonly log: string;
  readonly key: string;
  // The host keys the Namespace SSH gateway pinned for the host.
  readonly knownHosts: string;
  readonly sshdKnownHosts: string;
  readonly control: string;
  readonly maxLife: string;
  // The Sandbox's own Deadline as the detached host-expiry reads it: the
  // host dies at this instant even when use of it kept its own Deadline
  // further out.
  readonly deadline: string;
  // The OS of a host made by a Provider with more than one OS.
  readonly os: string;
  // Written by `create` once the Sandbox is made; an early Keeper waits
  // for it.
  readonly made: string;
}

// The folder that holds every Keeper's files on this machine.
export const runtimeDir = Effect.fn("paths.runtimeDir")(function* (
  provider: string,
) {
  const dir = yield* Config.string("PROOFBOX_RUNTIME_DIR").pipe(
    Config.withDefault(join(tmpdir(), `proofbox-${process.getuid?.() ?? 0}`)),
    Effect.mapError(
      (cause) =>
        new ProviderError({
          provider,
          reason: causeText(cause),
        }),
    ),
  );
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 }).pipe(
    // mkdir's mode only applies to a new dir; the socket must stay
    // unreachable by other local users even for a preexisting dir.
    Effect.zipRight(fs.chmod(dir, 0o700)),
    Effect.mapError(
      (error) =>
        new ProviderError({
          provider,
          reason: platformReason(error),
        }),
    ),
  );
  return dir;
});

export const keeperPaths = Effect.fn("paths.keeperPaths")(function* (id: {
  readonly provider: string;
  readonly name: string;
}) {
  const dir = yield* runtimeDir(id.provider);
  const stem = `${id.provider}-${id.name}`;
  return {
    dir,
    socket: join(dir, `${stem}.sock`),
    pid: join(dir, `${stem}.pid`),
    startLock: join(dir, `${stem}.start-lock`),
    log: join(dir, `${stem}.log`),
    key: join(dir, `${stem}.key`),
    knownHosts: join(dir, `${stem}.known-hosts`),
    sshdKnownHosts: join(dir, `${stem}.sshd-known-hosts`),
    control: join(dir, `${stem}.ctl`),
    maxLife: join(dir, `${stem}.max-life`),
    deadline: join(dir, `${stem}.deadline`),
    os: join(dir, `${stem}.os`),
    made: join(dir, `${stem}.made`),
  };
});

// The Keeper files of one Sandbox id.
export const keeperPathsOf = Effect.fn("paths.keeperPathsOf")(
  (id: {
    readonly prefix: string;
    readonly region: string | undefined;
    readonly name: string;
  }) => keeperPaths({ provider: id.prefix, name: fileStem(id) }),
);
