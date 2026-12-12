import { Command, CommandExecutor, FileSystem } from "@effect/platform";
import {
  Cause,
  Clock,
  Config,
  Duration,
  Effect,
  Option,
  Ref,
  Schedule,
} from "effect";
import { captureCommand } from "../command-events.ts";
import {
  deadlineSeconds,
  deadlineText,
  firstDeadline,
  parseSpan,
} from "../deadline.ts";
import {
  causeText,
  isSystemError,
  type ProviderError,
  ProviderLimitError,
  ProviderUnavailableError,
  platformReason,
  SshdStepError,
  UnknownRegionError,
} from "../errors.ts";
import { formatElapsed } from "../format-time.ts";
import {
  type HostFiles,
  hostFiles,
  removeHostFiles,
  stagingKey,
} from "../host-files.ts";
import { Progress } from "../progress.ts";
import type { Provider, ProviderLogin, SandboxRef } from "../provider.ts";
import { makeSandboxName } from "../sandbox-id.ts";
import { shellJoin } from "../shell.ts";
import { formatSize, type Size } from "../size.ts";
import type { NamespaceApi } from "./namespace-api.ts";
import { fail, type NamespaceHost, sandboxId } from "./namespace-host.ts";
import { DEFAULT_REGION, KNOWN_REGIONS } from "./regions.ts";
import type { Link, OpenLink } from "./ssh-link.ts";

type CreateRequest = Parameters<Provider["create"]>[0];

// `Effect.uninterruptibleMask`'s restore: lets a Ctrl-C land again.
type Restore = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
) => Effect.Effect<A, E, R>;

interface Limits {
  readonly span: Duration.Duration;
  readonly prepSpan: Duration.Duration;
  readonly limitSpan: Duration.Duration;
}

// Adds this Sandbox's key to the login's authorized_keys over the gateway
// link, runs the OS's line that starts sshd and prints its ed25519 host key,
// and pins that key (ADR 0024). False when the host gives no key.
const turnOnSshd = Effect.fn("namespaceCreate.turnOnSshd")(function* (
  link: Link,
  files: HostFiles,
  fs: FileSystem.FileSystem,
  start: string,
) {
  const pub = yield* fs.readFileString(files.publicKey).pipe(
    Effect.map((text) => text.trim()),
    Effect.mapError((error) => fail(platformReason(error))),
  );
  const result = yield* link.run(
    `mkdir -p ~/.ssh && chmod 700 ~/.ssh && { grep -qxF ${shellJoin([pub])} ~/.ssh/authorized_keys 2>/dev/null || printf '%s\\n' ${shellJoin([pub])} >> ~/.ssh/authorized_keys; } && chmod 600 ~/.ssh/authorized_keys && ${start}`,
  );
  if (result.exitCode !== 0 || !/^ssh-ed25519 \S+/.test(result.stdout)) {
    return false;
  }
  const [type, key] = result.stdout.trim().split(/\s+/);
  yield* fs
    .writeFileString(files.sshdKnownHosts, `127.0.0.1 ${type} ${key}\n`, {
      mode: 0o600,
    })
    .pipe(Effect.mapError((error) => fail(platformReason(error))));
  return true;
});

export const makeNamespaceCreate = (deps: {
  readonly api: NamespaceApi;
  readonly executor: CommandExecutor.CommandExecutor;
  readonly fs: FileSystem.FileSystem;
  readonly login: ProviderLogin;
  readonly openLink: OpenLink;
  readonly spawnDetached: (
    provider: string,
    rel: string,
    args: ReadonlyArray<string>,
  ) => Effect.Effect<unknown, ProviderError>;
  readonly hostFor: (os: string | undefined) => NamespaceHost;
}) => {
  const api = deps.api;
  const hostFor = deps.hostFor;
  const filesOf = (ref: SandboxRef) =>
    hostFiles({ prefix: "ns", region: ref.region, name: ref.name }).pipe(
      Effect.provideService(FileSystem.FileSystem, deps.fs),
    );
  const removeFiles = (ref: SandboxRef) =>
    removeHostFiles({ prefix: "ns", region: ref.region, name: ref.name }).pipe(
      Effect.provideService(FileSystem.FileSystem, deps.fs),
    );

  // create+wait can hang; bound the wait, then sweep whatever it
  // half-made.
  const createTimeout = Config.string("PROOFBOX_NS_CREATE_TIMEOUT").pipe(
    Config.withDefault("60s"),
  );

  // Host prep can stall on any host command; bound the whole part, then
  // delete the host, so a stall never holds the host's quota (#261).
  const prepareTimeout = Config.string("PROOFBOX_NS_PREPARE_TIMEOUT").pipe(
    Config.withDefault("15m"),
  );

  // A destroy frees the host's quota a moment after it returns, so a
  // create right behind a delete can land on a full-looking account:
  // give a plan-limit refusal this long to lift before reporting it.
  const limitWait = Config.string("PROOFBOX_NS_LIMIT_WAIT").pipe(
    Config.withDefault("45s"),
  );

  const limits = Effect.gen(function* () {
    const span = yield* parseSpan(
      "PROOFBOX_NS_CREATE_TIMEOUT",
      yield* createTimeout,
    );
    const prepSpan = yield* parseSpan(
      "PROOFBOX_NS_PREPARE_TIMEOUT",
      yield* prepareTimeout,
    );
    const limitSpan = yield* parseSpan(
      "PROOFBOX_NS_LIMIT_WAIT",
      yield* limitWait,
      {
        units: ["ms", "s", "m"],
        zero: true,
        example: "45s",
      },
    );
    return { span, prepSpan, limitSpan };
  }).pipe(Effect.mapError((error) => fail(causeText(error))));

  const removeStagedKey = (staged: {
    readonly key: string;
    readonly publicKey: string;
  }) =>
    Effect.all(
      [
        deps.fs.remove(staged.key, { force: true }).pipe(Effect.ignore),
        deps.fs.remove(staged.publicKey, { force: true }).pipe(Effect.ignore),
      ],
      { concurrency: "unbounded", discard: true },
    );

  const dropHost = (ref: SandboxRef) =>
    removeFiles(ref).pipe(
      Effect.ignore,
      Effect.zipRight(
        api.destroy(ref.region ?? "", ref.name).pipe(Effect.ignore),
      ),
    );

  // Turns on the host's own sshd over the gateway and opens its link
  // (ADR 0024), the same steps on every OS.
  const sshdStep = Effect.fn("namespaceCreate.sshdStep")(function* (
    gateway: Link,
    ref: SandboxRef,
    files: HostFiles,
    sshd: NamespaceHost["sshd"],
  ) {
    const progress = yield* Progress;
    const id = sandboxId(ref);
    const install = sshd.install;
    if (install !== undefined) {
      yield* progress.step(
        "installing sshd",
        gateway.run(install).pipe(
          Effect.filterOrFail(
            (installed) => installed.exitCode === 0,
            () => new SshdStepError({ id, what: "sshd cannot be installed" }),
          ),
        ),
      );
    }
    yield* progress.step(
      "starting sshd",
      turnOnSshd(gateway, files, deps.fs, sshd.start).pipe(
        Effect.filterOrFail(
          (on) => on,
          () => new SshdStepError({ id, what: "sshd cannot be started" }),
        ),
      ),
    );
    return yield* deps
      .openLink(ref, files, { by: "cli" }, { to: "sshd", user: sshd.user })
      .pipe(
        Effect.catchTag("ProviderUnavailableError", () =>
          Effect.fail(
            new SshdStepError({ id, what: "sshd cannot be reached" }),
          ),
        ),
      );
  });

  // The key, then the host under the create limit. A failure sweeps any
  // host this create half-made and removes the staged key.
  const reserveHost = Effect.fn("namespaceCreate.reserveHost")(function* (
    restore: Restore,
    req: CreateRequest,
    region: string,
    host: NamespaceHost,
    size: Size,
    limits: Limits,
  ) {
    const progress = yield* Progress;
    const staged = yield* stagingKey("ns").pipe(
      Effect.provideService(FileSystem.FileSystem, deps.fs),
    );
    const createToken = makeSandboxName();
    return yield* restore(
      Effect.gen(function* () {
        const keygen = yield* captureCommand(
          Command.make(
            "ssh-keygen",
            "-q",
            "-t",
            "ed25519",
            "-N",
            "",
            "-C",
            "proofbox",
            "-f",
            staged.key,
          ),
        ).pipe(
          Effect.provideService(CommandExecutor.CommandExecutor, deps.executor),
          Effect.mapError((error) =>
            isSystemError(error, "NotFound")
              ? fail("ssh-keygen failed: spawn ssh-keygen ENOENT")
              : fail(`ssh-keygen failed: ${causeText(error)}`),
          ),
        );
        if (keygen.exitCode !== 0) {
          return yield* fail(
            `ssh-keygen failed: exit ${keygen.exitCode}: ${keygen.stderr.trim()}`,
          );
        }
        // Max life counts from the create call, so the Sandbox's
        // maxLifeAt, the host-cap file the detached pushes read, and the
        // provisioning keepalive all stop at the same instant — anchor it
        // before the host is created, not after. Whole seconds, since the
        // Max life file holds whole seconds.
        const startedAt = yield* Clock.currentTimeMillis;
        const maxLifeAt = new Date(
          Math.floor((startedAt + Duration.toMillis(req.maxLife)) / 1000) *
            1000,
        );
        const sshKey = (yield* deps.fs
          .readFileString(staged.publicKey)
          .pipe(
            Effect.mapError((error) =>
              fail(`could not read the host key: ${platformReason(error)}`),
            ),
          )).trim();
        const { instanceId, deadline } = yield* Effect.timeoutOption(
          Effect.gen(function* () {
            const now = new Date(yield* Clock.currentTimeMillis);
            const deadline = firstDeadline({ now, idle: req.idle, maxLifeAt });
            const made = yield* api
              .create(region, {
                shape: {
                  os: req.os,
                  machineArch: host.machine.arch,
                  virtualCpu: size.cpu,
                  memoryMegabytes: size.ramGb * 1024,
                  selectors: host.machine.selectors,
                },
                labels: [
                  { name: "proofbox.os", value: req.os },
                  { name: "proofbox.region", value: region },
                  { name: "proofbox.size", value: formatSize(size) },
                  { name: "proofbox.create-token", value: createToken },
                ],
                deadline,
                authorizedSshKeys: [sshKey],
              })
              .pipe(
                Effect.retry({
                  while: (error) => error instanceof ProviderLimitError,
                  schedule: Schedule.spaced(Duration.seconds(5)).pipe(
                    Schedule.upTo(limits.limitSpan),
                  ),
                }),
              );
            yield* api.wait(region, made);
            return { instanceId: made, deadline };
          }),
          limits.span,
        ).pipe(
          Effect.flatMap((made) =>
            Option.isNone(made)
              ? Effect.fail(
                  new ProviderUnavailableError({
                    provider: "namespace",
                    reason: `Namespace did not make the host in ${formatElapsed(limits.span)}; deleted any half-made host. Try again`,
                  }),
                )
              : Effect.succeed(made.value),
          ),
          // A failed or interrupted create can leave a half-made host (a
          // timed-out call may have registered it, and Ctrl-C can land
          // before the host id is known). A limit makes nothing, so skip
          // the sweep there. A plain failure already has its one error
          // line; once a Ctrl-C is in the cause there may be none, so a
          // sweep that cannot finish says where to look.
          Effect.onError((cause) =>
            Option.exists(
              Cause.failureOption(cause),
              (error) => error instanceof ProviderLimitError,
            )
              ? Effect.void
              : Effect.gen(function* () {
                  const left = yield* api.list(region, [
                    { name: "proofbox.create-token", value: createToken },
                  ]);
                  yield* Effect.validateAll(
                    left,
                    (instance) =>
                      api
                        .destroy(region, instance.id)
                        .pipe(
                          Effect.catchTag(
                            "SandboxGoneError",
                            () => Effect.void,
                          ),
                        ),
                    { discard: true },
                  );
                }).pipe(
                  Effect.catchAll(() =>
                    Cause.isInterrupted(cause)
                      ? progress.warn(
                          "could not delete the host this create started; it may be left. Run: proofbox list",
                        )
                      : Effect.void,
                  ),
                ),
          ),
        );
        const ref: SandboxRef = { name: instanceId, region };
        return { ref, staged, maxLifeAt, deadline };
      }),
    ).pipe(Effect.onError(() => removeStagedKey(staged)));
  });

  // The host's local files and its expiry watcher. A failure removes them
  // and deletes the host.
  const storeHost = Effect.fn("namespaceCreate.storeHost")(function* (
    restore: Restore,
    req: CreateRequest,
    reserved: {
      readonly ref: SandboxRef;
      readonly staged: { readonly key: string; readonly publicKey: string };
      readonly maxLifeAt: Date;
      readonly deadline: Date;
    },
  ) {
    const { ref, staged, maxLifeAt, deadline } = reserved;
    return yield* restore(
      Effect.gen(function* () {
        if (maxLifeAt.getTime() <= (yield* Clock.currentTimeMillis)) {
          return yield* fail(
            "making the host took the whole Max life; try a larger --max-life",
          );
        }
        const files = yield* filesOf(ref);
        yield* Effect.gen(function* () {
          yield* deps.fs.writeFileString(
            files.maxLife,
            String(deadlineSeconds(maxLifeAt)),
            { mode: 0o600 },
          );
          yield* deps.fs.writeFileString(
            files.deadline,
            deadlineText(deadline),
            { mode: 0o600 },
          );
          yield* deps.fs.rename(staged.key, files.key);
          yield* deps.fs.rename(staged.publicKey, files.publicKey);
          yield* deps.fs.writeFileString(files.os, req.os, { mode: 0o600 });
        }).pipe(
          Effect.mapError((error) =>
            fail(`could not store the host key: ${platformReason(error)}`),
          ),
        );
        // The host's own Deadline starts when Namespace finishes creating it, so
        // it can sit later than the Max life; a detached process destroys
        // the host at the absolute Max life.
        yield* deps.spawnDetached("namespace", "namespace/expire-main", [
          ref.region ?? "",
          ref.name,
          String(deadlineSeconds(maxLifeAt)),
        ]);
        return { ref, files, maxLifeAt };
      }),
    ).pipe(
      Effect.onError(() =>
        removeStagedKey(staged).pipe(Effect.zipRight(dropHost(ref))),
      ),
    );
  });

  // The keep-alive and the host's own prep under the prepare limit. A
  // failure deletes the host; a stall deletes it and names the stuck step.
  const prepareHost = Effect.fn("namespaceCreate.prepareHost")(function* (
    restore: Restore,
    req: CreateRequest,
    host: NamespaceHost,
    size: Size,
    stored: {
      readonly ref: SandboxRef;
      readonly files: HostFiles;
      readonly maxLifeAt: Date;
    },
    prepSpan: Duration.Duration,
  ) {
    const { ref, files, maxLifeAt } = stored;
    const region = ref.region ?? "";
    const progress = yield* Progress;
    // The step host prep is in, for the timeout message: Progress keeps
    // the running label only when the output is live.
    const stuckAt = yield* Ref.make("opening the link to the host");
    const tracked = new Progress({
      ...progress,
      step: (label, effect) =>
        Ref.set(stuckAt, label).pipe(
          Effect.zipRight(progress.step(label, effect)),
        ),
    });
    // The extend loop lives in this scope, so it stops when the limit
    // runs out, before the host is deleted.
    const prepared = yield* restore(
      Effect.scoped(
        Effect.gen(function* () {
          // Provisioning can outlast the create duration (a cold image
          // build): keep the host's own Deadline ahead until the Sandbox
          // takes over, but never past the Max life. The recorded Deadline
          // moves with it — otherwise the host-expiry destroys a host that
          // is still being prepared once its initial allowance runs out.
          yield* Effect.forkScoped(
            Effect.repeat(
              Effect.gen(function* () {
                const now = new Date(yield* Clock.currentTimeMillis);
                if (now < maxLifeAt) {
                  const pushed = firstDeadline({
                    now,
                    idle: req.idle,
                    maxLifeAt,
                  });
                  yield* deps.fs
                    .writeFileString(files.deadline, deadlineText(pushed), {
                      mode: 0o600,
                    })
                    .pipe(Effect.ignore);
                  yield* api
                    .extend(
                      region,
                      ref.name,
                      Math.ceil((pushed.getTime() - now.getTime()) / 1000),
                    )
                    .pipe(Effect.ignore);
                }
              }),
              Schedule.spaced(Duration.seconds(15)),
            ),
          );
          // An early Keeper gives up when this create does.
          const giveUpAt = new Date(
            (yield* Clock.currentTimeMillis) + Duration.toMillis(prepSpan),
          );
          // The host is deleted when the limit runs out, so cleanup on it,
          // such as a `docker rm -f` on a stuck Docker, must not hold the
          // limit up: it ends in the background.
          return yield* Effect.timeoutOption(
            Effect.disconnect(
              Effect.scoped(
                Effect.gen(function* () {
                  const gateway = yield* deps.openLink(
                    ref,
                    files,
                    { by: "cli" },
                    { to: "gateway" },
                  );
                  const sshd = yield* sshdStep(gateway, ref, files, host.sshd);
                  if (req.startKeeper !== undefined) {
                    yield* req.startKeeper(ref, giveUpAt);
                  }
                  return yield* host.prepare(sshd, {
                    req,
                    ref,
                    size,
                    maxLifeAt,
                  });
                }).pipe(Effect.provideService(Progress, tracked)),
              ),
            ),
            prepSpan,
          );
        }),
      ),
    ).pipe(Effect.onError(() => dropHost(ref)));
    if (Option.isSome(prepared)) {
      return prepared.value;
    }
    const label = yield* Ref.get(stuckAt);
    const deleted = yield* restore(
      api.destroy(region, ref.name).pipe(
        Effect.catchTag("SandboxGoneError", () => Effect.void),
        Effect.as(true),
        Effect.catchAll(() =>
          progress
            .warn(
              "could not delete the host this create started; it may be left. Run: proofbox list",
            )
            .pipe(Effect.as(false)),
        ),
      ),
    ).pipe(
      // A Ctrl-C during the delete sends it again.
      Effect.onInterrupt(() => dropHost(ref)),
    );
    yield* removeFiles(ref).pipe(Effect.ignore);
    return yield* new ProviderUnavailableError({
      provider: "namespace",
      reason: `Namespace did not prepare the host in ${formatElapsed(prepSpan)} (stuck at: ${label})${deleted ? "; deleted the host" : ""}. Try again`,
    });
  });

  const create = Effect.fn("namespaceCreate.create")(
    function* (req: CreateRequest) {
      const login = yield* deps.login;
      const region = Option.getOrElse(login.region, () => DEFAULT_REGION);
      if (!KNOWN_REGIONS.includes(region)) {
        return yield* new UnknownRegionError({
          provider: "namespace",
          region,
          known: KNOWN_REGIONS,
        });
      }
      const host = hostFor(req.os);
      const size = req.size ?? host.defaultSize;
      // A bad limit fails before anything is made.
      const parsed = yield* limits;
      // A Ctrl-C between two phases waits for the next phase's `restore`,
      // where that phase's cleanup is already armed, so a host handed from
      // one phase to the next is never left behind.
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const reserved = yield* reserveHost(
            restore,
            req,
            region,
            host,
            size,
            parsed,
          );
          const stored = yield* storeHost(restore, req, reserved);
          return yield* prepareHost(
            restore,
            req,
            host,
            size,
            stored,
            parsed.prepSpan,
          );
        }),
      );
    },
    // A host that vanishes or drops its link mid-create is a Provider
    // error, not a gone Sandbox — the id was never handed out.
    Effect.catchTag("SandboxGoneError", "LinkDroppedError", (error) =>
      Effect.fail(fail(causeText(error))),
    ),
    Effect.scoped,
  );

  return create;
};
