import { join } from "node:path";
import { FileSystem } from "@effect/platform";
import { Effect } from "effect";
import { ProviderError, platformReason } from "./errors.ts";
import { keeperPathsOf, runtimeDir } from "./keeper/paths.ts";
import { fileStem } from "./sandbox-id.ts";

export interface HostFiles {
  readonly key: string;
  readonly publicKey: string;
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
  // The copy of the Work folder's hash list, as last sent from here.
  readonly hashList: string;
}

export type HostId = {
  readonly prefix: string;
  readonly region: string | undefined;
  readonly name: string;
};

export const hostFiles = Effect.fn("hostFiles.hostFiles")(function* (
  id: HostId,
) {
  const dir = yield* runtimeDir(id.prefix);
  const stem = `${id.prefix}-${fileStem(id)}`;
  return {
    key: join(dir, `${stem}.key`),
    publicKey: join(dir, `${stem}.key.pub`),
    knownHosts: join(dir, `${stem}.known-hosts`),
    sshdKnownHosts: join(dir, `${stem}.sshd-known-hosts`),
    control: join(dir, `${stem}.ctl`),
    maxLife: join(dir, `${stem}.max-life`),
    deadline: join(dir, `${stem}.deadline`),
    os: join(dir, `${stem}.os`),
    hashList: join(dir, `${stem}.work-hashes.json`),
  } satisfies HostFiles;
});

// The gateway key and the stored gateway target sit next to a link's
// control socket.
export const linkFiles = (control: string) => {
  const stem = control.replace(/\.ctl$/, "");
  return { key: `${stem}.sshkey`, target: `${stem}.sshtarget` };
};

// The key a create makes before Namespace names its host.
export const stagingKey = Effect.fn("hostFiles.stagingKey")(function* (
  prefix: string,
) {
  const key = join(
    yield* runtimeDir(prefix),
    `${prefix}-new-${process.pid}.key`,
  );
  return { key, publicKey: `${key}.pub` };
});

// The Sandboxes this machine started for one Provider: each has a Max life
// file in the runtime dir, which the detached host-expiry watches, so these
// are the Sandboxes that need this machine's login to stop. The file stem
// is `fileStem`'s `<region>:<name>`, or `<name>` without a region.
export const listHosts = Effect.fn("hostFiles.listHosts")(function* (
  prefix: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const entries = yield* fs.readDirectory(yield* runtimeDir(prefix)).pipe(
    Effect.mapError(
      (error) =>
        new ProviderError({
          provider: prefix,
          reason: platformReason(error),
        }),
    ),
  );
  return entries.flatMap((entry) => {
    const stem = /^(.+)\.max-life$/.exec(entry)?.[1];
    if (stem === undefined || !stem.startsWith(`${prefix}-`)) {
      return [];
    }
    const rest = stem.slice(prefix.length + 1);
    const colon = rest.lastIndexOf(":");
    return [
      colon === -1
        ? { name: rest, region: undefined }
        : { name: rest.slice(colon + 1), region: rest.slice(0, colon) },
    ];
  });
});

// Create's cleanup, delete, and the list prune all remove a host's local
// files, so they share one list.
export const removeHostFiles = Effect.fn("hostFiles.removeHostFiles")(
  function* (id: HostId) {
    const fs = yield* FileSystem.FileSystem;
    const files = yield* hostFiles(id);
    const link = linkFiles(files.control);
    yield* Effect.forEach(
      [
        files.key,
        files.publicKey,
        files.maxLife,
        files.deadline,
        files.os,
        files.hashList,
        files.control,
        (yield* keeperPathsOf(id)).socket,
        link.key,
        link.target,
        files.knownHosts,
        files.sshdKnownHosts,
      ],
      (file) => fs.remove(file, { force: true }).pipe(Effect.ignore),
      { concurrency: "unbounded", discard: true },
    );
  },
);
