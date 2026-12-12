// One Sandbox's container, wherever its Docker runs: the Docker Provider and
// the Namespace Linux host reach a container only through it (ADR 0004).
import { Effect, Option } from "effect";
import type { ChecksShell } from "../command-checks.ts";
import { parseDeadline } from "../deadline.ts";
import { ProviderError, SandboxGoneError } from "../errors.ts";
import type { ExecOptions, ExecStream, SandboxInfo } from "../provider.ts";
import {
  type ProviderBrand,
  sandboxInfoFromLabels,
} from "../sandbox-labels.ts";
import type { DockerClient, DockerError } from "./docker-client.ts";

// The checks around a command in a Linux container, run as root: the
// Deadline file `get` reads, the cgroup's OOM-kill count, and the command
// as `app` in `/home/app`, as `docker exec -u app` ran it.
export const LINUX_CHECKS: ChecksShell = {
  push: 'tmp=/run/proofbox/.deadline.$$; printf "%s\\n" "$d" > "$tmp" && mv "$tmp" /run/proofbox/deadline',
  kills:
    "{ cat /sys/fs/cgroup/memory.events 2>/dev/null || cat /sys/fs/cgroup/memory/memory.oom_control; } | sed -n 's/^oom_kill //p'",
  run: 'unset PWD OLDPWD; HOME=/home/app setpriv --reuid=app --regid=app --init-groups "$@"',
};

export interface DockerSandbox<E> {
  readonly container: string;
  // The Sandbox in its container, or none when Docker has no such
  // container.
  readonly read: Effect.Effect<
    Option.Option<SandboxInfo>,
    DockerError | SandboxGoneError | E
  >;
  // Sets the Deadline `seconds` from the container's own clock.
  readonly writeDeadline: (
    seconds: number,
  ) => Effect.Effect<void, DockerError | SandboxGoneError | E>;
  readonly call: (
    argv: ReadonlyArray<string>,
    options?: ExecOptions,
  ) => ExecStream;
}

export const dockerSandbox = <E>(
  client: DockerClient<E>,
  brand: ProviderBrand,
  name: string,
  region?: string,
): DockerSandbox<E> => {
  const container = `proofbox-${name}`;
  const gone = new SandboxGoneError({ id: brand.id(name) });
  const fail = (reason: string) =>
    new ProviderError({ provider: brand.provider, reason });

  // A container that stops or goes between the inspect and the Deadline
  // read is missing rather than malformed.
  const read = Effect.gen(function* () {
    const found = yield* client.inspect(container);
    if (Option.isNone(found)) {
      return Option.none<SandboxInfo>();
    }
    if (!found.value.running) {
      return yield* gone;
    }
    const deadlineRead = yield* client.execText(container, "root", [
      "cat",
      "/run/proofbox/deadline",
    ]);
    const deadline = parseDeadline(deadlineRead.stdout);
    if (deadlineRead.exitCode !== 0 || Option.isNone(deadline)) {
      const stderr = deadlineRead.stderr.toLowerCase();
      if (
        stderr.includes("no such container") ||
        stderr.includes("is not running")
      ) {
        return Option.none<SandboxInfo>();
      }
      return yield* fail(
        `could not read the Deadline: ${deadlineRead.stderr.trim() || deadlineRead.stdout.trim()}`,
      );
    }
    return Option.some(
      yield* sandboxInfoFromLabels(
        brand,
        name,
        found.value.labels,
        deadline.value,
        region,
      ),
    );
  });

  const writeDeadline = Effect.fn("dockerSandbox.writeDeadline")(function* (
    seconds: number,
  ) {
    const written = yield* client.execText(container, "root", [
      "sh",
      "-c",
      'tmp=/run/proofbox/.deadline.$$; printf "%s\\n" "$(( $(date +%s) + $1 ))" > "$tmp" && mv "$tmp" /run/proofbox/deadline',
      "sh",
      String(seconds),
    ]);
    if (written.exitCode !== 0) {
      // A container that went is gone, as a read of it says.
      const stderr = written.stderr.toLowerCase();
      if (
        stderr.includes("no such container") ||
        stderr.includes("is not running")
      ) {
        return yield* gone;
      }
      return yield* fail(
        `could not write the Deadline: ${written.stderr.trim()}`,
      );
    }
  });

  return {
    container,
    read,
    writeDeadline,
    // One root `docker exec` per command: the command run's script pushes,
    // counts, and drops to `app` around it (ADR 0015).
    call: (argv, options) =>
      client.execStream(container, argv, options, "root"),
  };
};
