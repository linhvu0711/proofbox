import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pickShard, writeTimes } from "../scripts/times-list.ts";
import { cleanupEnvs, trackTempDir } from "./support/cli.ts";

// A repo root with an empty test folder, removed after the test.
const makeRoot = () => {
  const root = mkdtempSync(join(tmpdir(), "proofbox-times-"));
  trackTempDir(root);
  mkdirSync(join(root, "test"));
  return root;
};

describe("test shard split", () => {
  afterEach(cleanupEnvs);

  it("puts each file in exactly one shard, longest first into the lighter shard", () => {
    // Given: five files, one as long as the other four together
    const root = makeRoot();
    const file = (name: string) => join(root, "test", name);
    writeTimes(root, {
      [file("a.test.ts")]: 100,
      [file("b.test.ts")]: 40,
      [file("c.test.ts")]: 30,
      [file("d.test.ts")]: 20,
      [file("e.test.ts")]: 10,
    });
    const files = ["a", "b", "c", "d", "e"].map((name) =>
      file(`${name}.test.ts`),
    );
    // When
    const shards = [pickShard(root, files, 1, 2), pickShard(root, files, 2, 2)];
    // Then
    expect(shards).toEqual([
      [file("a.test.ts")],
      [
        file("b.test.ts"),
        file("c.test.ts"),
        file("d.test.ts"),
        file("e.test.ts"),
      ],
    ]);
  });

  it("a file missing from the time list runs in exactly one shard", () => {
    // Given: new.test.ts is not in the list, so it counts as the mean
    const root = makeRoot();
    const file = (name: string) => join(root, "test", name);
    writeTimes(root, {
      [file("a.test.ts")]: 100,
      [file("b.test.ts")]: 40,
      [file("c.test.ts")]: 30,
    });
    const files = ["a", "b", "c", "new"].map((name) => file(`${name}.test.ts`));
    // When
    const shards = [pickShard(root, files, 1, 2), pickShard(root, files, 2, 2)];
    // Then
    expect(shards).toEqual([
      [file("a.test.ts")],
      [file("new.test.ts"), file("b.test.ts"), file("c.test.ts")],
    ]);
  });

  it("an empty time list splits the files by count", () => {
    // Given: no file in the list
    const root = makeRoot();
    const file = (name: string) => join(root, "test", name);
    writeTimes(root, {});
    const files = ["a", "b", "c"].map((name) => file(`${name}.test.ts`));
    // When
    const shards = [pickShard(root, files, 1, 2), pickShard(root, files, 2, 2)];
    // Then
    expect(shards).toEqual([
      [file("a.test.ts"), file("c.test.ts")],
      [file("b.test.ts")],
    ]);
  });
});
