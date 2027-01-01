import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import setupCliBundle from "./support/cli-bundle.ts";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const distDir = join(repoRoot, "dist");

const snapshotDist = () =>
  existsSync(distDir)
    ? readdirSync(distDir)
        .sort()
        .map((name) => ({
          name,
          mtimeMs: statSync(join(distDir, name)).mtimeMs,
        }))
    : undefined;

const makeProject = () => {
  let cliEntry: string | undefined;
  return {
    project: {
      provide: (_key: "cliEntry", value: string) => {
        cliEntry = value;
      },
    },
    entry: () => cliEntry,
  };
};

describe("cli-bundle globalSetup", () => {
  it("two concurrent setups build separate bundles without touching dist/ and remove them on teardown", async () => {
    // Given
    const distBefore = snapshotDist();
    const first = makeProject();
    const second = makeProject();

    // When
    const [teardownFirst, teardownSecond] = await Promise.all([
      setupCliBundle(first.project),
      setupCliBundle(second.project),
    ]);

    const firstEntry = first.entry();
    const secondEntry = second.entry();
    const firstExistsBefore =
      firstEntry !== undefined && existsSync(firstEntry);
    const secondExistsBefore =
      secondEntry !== undefined && existsSync(secondEntry);

    try {
      teardownFirst();
    } finally {
      teardownSecond();
    }

    // Then
    expect(firstEntry).toBeDefined();
    expect(secondEntry).toBeDefined();
    expect(firstEntry).not.toBe(secondEntry);

    const firstRel = relative(repoRoot, firstEntry ?? "");
    const secondRel = relative(repoRoot, secondEntry ?? "");
    expect(firstRel).toMatch(/^\.test-bundle-[0-9a-f-]+\/main\.js$/);
    expect(secondRel).toMatch(/^\.test-bundle-[0-9a-f-]+\/main\.js$/);
    expect(firstExistsBefore).toBe(true);
    expect(secondExistsBefore).toBe(true);
    expect(existsSync(dirname(firstEntry ?? ""))).toBe(false);
    expect(existsSync(dirname(secondEntry ?? ""))).toBe(false);
    expect(snapshotDist()).toEqual(distBefore);
  });
});
