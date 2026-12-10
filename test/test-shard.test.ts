import { describe, expect, it } from "vitest";
import { shardFiles } from "../scripts/test-shard.ts";

describe("test shard split", () => {
  it("puts each file in exactly one shard, longest first into the lighter shard", () => {
    // Given: five files, one as long as the other four together
    const files = [
      "test/a.test.ts",
      "test/b.test.ts",
      "test/c.test.ts",
      "test/d.test.ts",
      "test/e.test.ts",
    ];
    const times = {
      "test/a.test.ts": 100,
      "test/b.test.ts": 40,
      "test/c.test.ts": 30,
      "test/d.test.ts": 20,
      "test/e.test.ts": 10,
    };
    // When
    const shards = shardFiles(files, times, 2);
    // Then
    expect(shards).toEqual([
      ["test/a.test.ts"],
      ["test/b.test.ts", "test/c.test.ts", "test/d.test.ts", "test/e.test.ts"],
    ]);
  });

  it("a file missing from the time list runs in exactly one shard", () => {
    // Given: new.test.ts is not in the list, so it counts as the mean
    const files = [
      "test/a.test.ts",
      "test/b.test.ts",
      "test/c.test.ts",
      "test/new.test.ts",
    ];
    const times = {
      "test/a.test.ts": 100,
      "test/b.test.ts": 40,
      "test/c.test.ts": 30,
    };
    // When
    const shards = shardFiles(files, times, 2);
    // Then
    expect(shards).toEqual([
      ["test/a.test.ts"],
      ["test/new.test.ts", "test/b.test.ts", "test/c.test.ts"],
    ]);
  });

  it("an empty time list splits the files by count", () => {
    // Given: no file in the list
    const files = ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"];
    // When
    const shards = shardFiles(files, {}, 2);
    // Then
    expect(shards).toEqual([
      ["test/a.test.ts", "test/c.test.ts"],
      ["test/b.test.ts"],
    ]);
  });
});
