import { join } from "node:path";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { describe, expect } from "vitest";
import { listHosts } from "../src/host-files.ts";
import { inRuntime } from "./support/fake-ssh.ts";
import { nodeFs } from "./support/node-fs.ts";

describe("Host files", () => {
  for (const [name, prefix, stem, listed] of [
    [
      "lists a host with a region by its Max life file",
      "ns",
      "ns-us:abc123def4567",
      { name: "abc123def4567", region: "us" },
    ],
    [
      "lists a host with no region by its Max life file",
      "fake",
      "fake-abc123def4567",
      { name: "abc123def4567", region: undefined },
    ],
  ] as const) {
    it.effect(name, () =>
      inRuntime((runtime) =>
        Effect.gen(function* () {
          // Given: the host's Max life file and its Deadline file
          yield* nodeFs.writeFileString(join(runtime, `${stem}.max-life`), "");
          yield* nodeFs.writeFileString(join(runtime, `${stem}.deadline`), "");
          // When
          const hosts = yield* listHosts(prefix);
          // Then
          expect(hosts).toEqual([listed]);
        }),
      ),
    );
  }
});
