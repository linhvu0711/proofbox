import { it } from "@effect/vitest";
import { Effect } from "effect";
import { describe, expect } from "vitest";
import { SandboxInfo } from "../src/provider.ts";
import {
  encodeLabels,
  type ProviderBrand,
  sandboxInfoFromLabels,
} from "../src/sandbox-labels.ts";

describe("Sandbox labels", () => {
  const brand: ProviderBrand = {
    provider: "docker",
    id: (name) => `docker:${name}`,
  };
  const labels = (idleSeconds: string) => ({
    "proofbox.name": "box",
    "proofbox.os": "linux",
    "proofbox.created-at": "2026-01-01T00:00:00Z",
    "proofbox.idle-seconds": idleSeconds,
    "proofbox.max-life-at": "2099-01-01T00:00:00Z",
  });

  it.effect.each([{ label: "0" }, { label: "-5" }, { label: "1.5" }])(
    "an idle-seconds label of $label fails to decode",
    ({ label }) =>
      Effect.gen(function* () {
        // Given: a container whose idle label is not a whole positive number
        // When
        const error = yield* Effect.flip(
          sandboxInfoFromLabels(
            brand,
            "box",
            labels(label),
            new Date(4_000_000_000_000),
          ),
        );
        // Then
        expect(error).toMatchObject({
          _tag: "ProviderError",
          provider: "docker",
        });
      }),
  );

  it.effect("an idle-seconds label of 300 decodes to 300 seconds", () =>
    Effect.gen(function* () {
      // Given: a container with a good idle label
      // When
      const info = yield* sandboxInfoFromLabels(
        brand,
        "box",
        labels("300"),
        new Date(4_000_000_000_000),
      );
      // Then
      expect(info.idleSeconds).toBe(300);
    }),
  );

  const dockerLabels = {
    name: "abc123",
    os: "linux" as const,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    idleSeconds: 300,
    maxLifeAt: new Date("2099-01-01T00:00:00Z"),
    base: "0123456789ab",
  };
  const dockerRaw = {
    "proofbox.name": "abc123",
    "proofbox.os": "linux",
    "proofbox.created-at": "2026-01-01T00:00:00.000Z",
    "proofbox.idle-seconds": "300",
    "proofbox.max-life-at": "2099-01-01T00:00:00.000Z",
    "proofbox.base-version": "0123456789ab",
  };
  const dockerInfo = {
    name: "abc123",
    region: "us",
    os: "linux" as const,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    idleSeconds: 300,
    deadline: new Date(4_000_000_000_000),
    maxLifeAt: new Date("2099-01-01T00:00:00Z"),
    base: "0123456789ab",
  };

  it.effect.each([
    {
      writer: "the Docker Provider",
      labels: dockerLabels,
      raw: dockerRaw,
      info: new SandboxInfo(dockerInfo),
    },
    {
      writer: "the Linux host",
      labels: {
        ...dockerLabels,
        snapshot: "5ea1f00d",
        size: { cpu: 2, ramGb: 4 },
      },
      raw: {
        ...dockerRaw,
        "proofbox.snapshot": "5ea1f00d",
        "proofbox.size": "2x4",
      },
      info: new SandboxInfo({
        ...dockerInfo,
        snapshot: "5ea1f00d",
        size: { cpu: 2, ramGb: 4 },
      }),
    },
    {
      writer: "the Mac host",
      labels: {
        name: "abc123def4567",
        os: "macos" as const,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        idleSeconds: 300,
        maxLifeAt: new Date("2099-01-01T00:00:00Z"),
        size: { cpu: 4, ramGb: 7 },
      },
      raw: {
        "proofbox.name": "abc123def4567",
        "proofbox.os": "macos",
        "proofbox.created-at": "2026-01-01T00:00:00.000Z",
        "proofbox.idle-seconds": "300",
        "proofbox.max-life-at": "2099-01-01T00:00:00.000Z",
        "proofbox.size": "4x7",
      },
      info: new SandboxInfo({
        name: "abc123def4567",
        region: "us",
        os: "macos",
        createdAt: new Date("2026-01-01T00:00:00Z"),
        idleSeconds: 300,
        deadline: new Date(4_000_000_000_000),
        maxLifeAt: new Date("2099-01-01T00:00:00Z"),
        size: { cpu: 4, ramGb: 7 },
      }),
    },
  ])(
    "labels $writer writes read back to its Sandbox info",
    ({ labels, raw, info }) =>
      Effect.gen(function* () {
        // Given: the labels one writer hands the module
        // When: written, then read back the way Docker's inspect and the
        // Mac's labels file hand them back
        const written = yield* encodeLabels(brand, labels);
        const read = yield* sandboxInfoFromLabels(
          brand,
          labels.name,
          JSON.parse(JSON.stringify(written)) as unknown,
          new Date(4_000_000_000_000),
          "us",
        );
        // Then
        expect(written).toStrictEqual(raw);
        expect(read).toEqual(info);
      }),
  );
});
