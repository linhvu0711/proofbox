import { Option } from "effect";

// A Snapshot is a committed Sandbox container, kept in the tenant's
// registry next to the Base image, so the image never passes through the
// Caller's machine.

export const snapshotTag = (tenant: string, fingerprint: string) =>
  `nscr.io/${tenant}/proofbox-snapshot-linux:${fingerprint}`;

// The pushed image's repository and digest, as the Registry API names them,
// from its repo digest `<host>/<tenant>/<repo>@sha256:<digest>`. None when
// the digest is not under the tag's registry.
export const snapshotImage = (
  tag: string,
  repoDigest: string,
): Option.Option<{ readonly repository: string; readonly digest: string }> => {
  const prefix = tag.slice(0, tag.lastIndexOf("/") + 1);
  if (!repoDigest.startsWith(prefix)) {
    return Option.none();
  }
  const image = repoDigest.slice(prefix.length);
  const at = image.indexOf("@");
  return Option.some({
    repository: image.slice(0, at),
    digest: image.slice(at + 1),
  });
};

// The Registry API's repository of an image tag: its name, without the
// registry host, the tenant and the tag.
export const registryRepository = (tag: string) =>
  tag.slice(tag.lastIndexOf("/") + 1, tag.lastIndexOf(":"));
