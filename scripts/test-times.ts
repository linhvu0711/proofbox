import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema } from "effect";
import { TIMES_FILE } from "./test-shard.ts";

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
      // The report holds the runner's absolute path; the list keys a file by
      // its path from the repo root, as the sequencer does.
      const file = result.name.slice(result.name.indexOf("/test/") + 1);
      times[file] = Math.round(result.endTime - result.startTime);
    }
  }
  const sorted = Object.fromEntries(
    Object.entries(times).sort(([a], [b]) => a.localeCompare(b)),
  );
  writeFileSync(`${TIMES_FILE}.tmp`, `${JSON.stringify(sorted, null, 2)}\n`);
  renameSync(`${TIMES_FILE}.tmp`, TIMES_FILE);
  console.log(`wrote ${Object.keys(sorted).length} files to ${TIMES_FILE}`);
} finally {
  rmSync(folder, { recursive: true, force: true });
}
