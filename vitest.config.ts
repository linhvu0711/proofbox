import { configDefaults, defineConfig } from "vitest/config";
import { TimeSequencer } from "./scripts/test-shard.ts";

export default defineConfig({
  test: {
    globalSetup: ["test/support/cli-bundle.ts"],
    include: ["test/**/*.test.ts"],
    exclude: [
      ...configDefaults.exclude,
      "test/**/*.docker.test.ts",
      "test/**/*.namespace.test.ts",
    ],
    // Many tests start CLI processes. On all cores, or with two suites at
    // once, the machine overloads and these run several times slower. Half
    // the cores keeps a busy machine usable. The limit is a guard against a
    // hang: 2x the slowest unit test on CI, 11.1 s on 2026-12-10 (#332),
    // rounded up to the next 5 s. CI runs the files in two jobs, `pnpm test
    // --maxWorkers=2 --shard=<n>/2` (ci.yml), split by the times in
    // test/times.json (scripts/times-list.ts).
    testTimeout: 25_000,
    maxWorkers: "50%",
    sequence: { sequencer: TimeSequencer },
  },
});
