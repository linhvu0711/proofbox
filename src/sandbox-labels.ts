// The proofbox.* labels a Sandbox carries: on its container for the Docker
// Provider and a Namespace Linux host, in a labels file on a Mac. The keys
// and their text never change, since Sandboxes an older proofbox made still
// carry them.
import { Effect, Option, Schema } from "effect";
import { causeText, ProviderError, SandboxGoneError } from "./errors.ts";
import { Os, SandboxInfo } from "./provider.ts";
import { SizeText } from "./size.ts";

export interface ProviderBrand {
  readonly provider: string;
  readonly id: (name: string) => string;
}

// An optional field is exact, so a Sandbox with no Snapshot or no size
// gets no such label rather than one that reads `undefined`.
export const SandboxLabels = Schema.Struct({
  name: Schema.propertySignature(Schema.String).pipe(
    Schema.fromKey("proofbox.name"),
  ),
  os: Schema.propertySignature(Os).pipe(Schema.fromKey("proofbox.os")),
  createdAt: Schema.propertySignature(Schema.Date).pipe(
    Schema.fromKey("proofbox.created-at"),
  ),
  idleSeconds: Schema.propertySignature(
    Schema.NumberFromString.pipe(Schema.int(), Schema.positive()),
  ).pipe(Schema.fromKey("proofbox.idle-seconds")),
  maxLifeAt: Schema.propertySignature(Schema.Date).pipe(
    Schema.fromKey("proofbox.max-life-at"),
  ),
  base: Schema.optionalWith(Schema.String, { exact: true }).pipe(
    Schema.fromKey("proofbox.base-version"),
  ),
  snapshot: Schema.optionalWith(Schema.String, { exact: true }).pipe(
    Schema.fromKey("proofbox.snapshot"),
  ),
  size: Schema.optionalWith(SizeText, { exact: true }).pipe(
    Schema.fromKey("proofbox.size"),
  ),
});
export type SandboxLabels = typeof SandboxLabels.Type;

const Owner = Schema.Struct({ name: SandboxLabels.fields.name });

export const encodeLabels = Effect.fn("sandboxLabels.encodeLabels")(
  (brand: ProviderBrand, labels: SandboxLabels) =>
    Schema.encode(SandboxLabels)(labels).pipe(
      Effect.mapError(
        (error) =>
          new ProviderError({
            provider: brand.provider,
            reason: causeText(error),
          }),
      ),
    ),
);

// Whether the labels name this Sandbox: a container or a file with other
// labels, or none, is not proofbox's.
export const labelsOwnedBy = (raw: unknown, name: string): boolean =>
  Schema.decodeUnknownOption(Owner)(raw).pipe(
    Option.exists((owner) => owner.name === name),
  );

// Labels and the Deadline file are the whole persisted state; the Docker
// Provider and both Namespace hosts build SandboxInfo the same way from
// them.
export const sandboxInfoFromLabels = Effect.fn(
  "sandboxLabels.sandboxInfoFromLabels",
)(function* (
  brand: ProviderBrand,
  name: string,
  rawLabels: unknown,
  deadline: Date,
  region?: string,
) {
  if (!labelsOwnedBy(rawLabels, name)) {
    return yield* new SandboxGoneError({ id: brand.id(name) });
  }
  const labels = yield* Schema.decodeUnknown(SandboxLabels)(rawLabels).pipe(
    Effect.mapError(
      (error) =>
        new ProviderError({
          provider: brand.provider,
          reason: causeText(error),
        }),
    ),
  );
  return new SandboxInfo({ ...labels, region, deadline });
});
