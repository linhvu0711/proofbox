import type { Effect, Scope } from "effect";
import type { ChecksShell, Transport } from "../command-checks.ts";
import {
  type LinkDroppedError,
  ProviderError,
  type ProviderUnavailableError,
  SandboxGoneError,
} from "../errors.ts";
import type { Progress } from "../progress.ts";
import type {
  Os,
  OsOffer,
  Provider,
  SandboxCallError,
  SandboxFolders,
  SandboxInfo,
  SandboxRef,
} from "../provider.ts";
import { formatSandboxId } from "../sandbox-id.ts";
import type { Size } from "../size.ts";
import type { Link } from "./ssh-link.ts";

// What the Namespace Provider asks of one host's OS. The Provider keeps the
// Namespace API calls and list, and create (`namespace-create.ts`) runs the
// create flow once; a Linux host and a Mac host each do the steps that
// differ by OS.
export interface NamespaceHost {
  readonly os: Os;
  // How create turns on the host's own sshd (ADR 0024).
  readonly sshd: {
    // Installs sshd on a host that lacks it.
    readonly install?: string | undefined;
    // Starts sshd and prints its ed25519 host key.
    readonly start: string;
    // The user sshd logs in as.
    readonly user: string;
  };
  // Reads the Sandbox over the host's link.
  readonly read: (
    link: Link,
    ref: SandboxRef,
  ) => Effect.Effect<SandboxInfo, SandboxCallError>;
  // Sets the Sandbox's Deadline `seconds` from the host's own clock. A
  // Sandbox that went fails gone.
  readonly writeDeadline: (
    link: Link,
    ref: SandboxRef,
    seconds: number,
  ) => Effect.Effect<
    void,
    ProviderError | ProviderUnavailableError | SandboxGoneError
  >;
  // The shell the command run's checks are written in (ADR 0015).
  readonly checks: ChecksShell;
  // How one argv reaches the Sandbox over the host's link.
  readonly call: (link: Link, ref: SandboxRef) => Transport["call"];
  // Whether the runtime's stderr before the checks start says the Sandbox
  // is gone; a host whose runtime never says so leaves it out.
  readonly isGone?: ((stderr: string) => boolean) | undefined;
  // Sets up VNC for one Live view and gives its password. Scoped: the
  // view's finalizer runs when the scope closes.
  readonly livePassword: (
    link: Link,
    ref: SandboxRef,
  ) => Effect.Effect<
    string,
    | ProviderError
    | ProviderUnavailableError
    | SandboxGoneError
    | LinkDroppedError,
    Scope.Scope
  >;
  // What create offers on this OS.
  readonly offer: OsOffer;
  readonly defaultSize: Size;
  // What create asks Namespace for, past the size.
  readonly machine: {
    readonly arch: "amd64" | "arm64";
    readonly selectors: ReadonlyArray<{
      readonly name: string;
      readonly value: string;
    }>;
  };
  // Prepares the Sandbox once create has turned on the host's sshd and
  // opened its link.
  readonly prepare: (
    sshd: Link,
    made: MakeRequest,
  ) => Effect.Effect<
    SandboxInfo,
    CreateError | SandboxGoneError | LinkDroppedError,
    Progress
  >;
  // Where proofbox keeps its own files in the Sandbox.
  readonly folders: SandboxFolders;
}

// What create hands a host once Namespace has made it.
export interface MakeRequest {
  readonly req: Parameters<Provider["create"]>[0];
  readonly ref: SandboxRef;
  readonly size: Size;
  readonly maxLifeAt: Date;
  // Runs `parts` at the same time under one Progress line, `label`. The
  // prepare limit names each part that still runs when it runs out.
  readonly together: <E>(
    label: string,
    parts: ReadonlyArray<{
      readonly label: string;
      readonly run: Effect.Effect<void, E>;
    }>,
  ) => Effect.Effect<void, E>;
}

// A host fails only with what create may fail with.
type CreateError = Effect.Effect.Error<ReturnType<Provider["create"]>>;

export const fail = (reason: string) =>
  new ProviderError({ provider: "namespace", reason });

export const sandboxId = (ref: SandboxRef) =>
  formatSandboxId({ provider: "ns", region: ref.region, name: ref.name });

// `unfinished`: the host is there, but create never made its Sandbox.
export const gone = (ref: SandboxRef, unfinished?: true) =>
  new SandboxGoneError({ id: sandboxId(ref), unfinished });

export const brandFor = (ref: SandboxRef) => ({
  provider: "namespace",
  id: () => sandboxId(ref),
});
