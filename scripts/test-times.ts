import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Schema } from "effect";
import { writeTimes } from "./times-list.ts";

// Rebuilds test/times.json from the JSON reports the two CI test shards
// upload: `pnpm test:times <run id>`.

const VitestReport = Schema.Struct({
  testResults: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      startTime: Schema.Number,
      endTime: Schema.Number,
    }),
  ),
});

const root = fileURLToPath(new URL("../", import.meta.url));

const runId = process.argv[2];
if (runId === undefined) {
  console.error("usage: pnpm test:times <run id>");
  process.exit(1);
}

const folder = mkdtempSync(join(tmpdir(), "proofbox-test-times-"));
try {
  execFileSync(
    "gh",
    ["run", "download", runId, "--pattern", "test-times-*", "--dir", folder],
    { stdio: "inherit" },
  );
  const times: Record<string, number> = {};
  for (const artifact of readdirSync(folder)) {
    const report = Schema.decodeUnknownSync(Schema.parseJson(VitestReport))(
      readFileSync(join(folder, artifact, "test-times.json"), "utf8"),
    );
    for (const result of report.testResults) {
      times[result.name] = Math.round(result.endTime - result.startTime);
    }
  }
  const path = writeTimes(root, times);
  console.log(`wrote ${Object.keys(times).length} files to ${path}`);
} finally {
  rmSync(folder, { recursive: true, force: true });
}
