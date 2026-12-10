import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { Schema } from "effect";
import type { TestSpecification } from "vitest/node";
import { BaseSequencer } from "vitest/node";

// How long each test file took on CI, in ms, keyed by its path from the
// repo root. scripts/test-times.ts writes it from a CI run's shard reports.
export const TIMES_FILE = "test/times.json";

export const TimesFile = Schema.Record({
  key: Schema.String,
  value: Schema.Number.pipe(Schema.int(), Schema.nonNegative()),
});

// Splits files into `count` shards of about equal time: longest first, each
// into the shard with the least time so far. A file the list lacks counts as
// the mean of the listed ones, so it still runs in exactly one shard. The
// order is fixed, so each CI job gets the same split on its own.
export const shardFiles = (
  files: readonly string[],
  times: Readonly<Record<string, number>>,
  count: number,
): string[][] => {
  const listed = files.flatMap((file) => {
    const time = times[file];
    return time === undefined ? [] : [time];
  });
  const mean =
    listed.length === 0
      ? 1
      : listed.reduce((sum, time) => sum + time, 0) / listed.length;
  const timed = files
    .map((file) => ({ file, time: times[file] ?? mean }))
    .sort((a, b) =>
      a.time === b.time ? a.file.localeCompare(b.file) : b.time - a.time,
    );
  const shards = Array.from(
    { length: count },
    (): { files: string[]; total: number } => ({ files: [], total: 0 }),
  );
  for (const { file, time } of timed) {
    const lightest = shards.reduce((best, shard) =>
      shard.total < best.total ? shard : best,
    );
    lightest.files.push(file);
    lightest.total += time;
  }
  return shards.map((shard) => shard.files);
};

// Vitest's own shard cuts files by a hash of their path into equal counts,
// which piles slow files together. This one splits by the times in
// test/times.json; Vitest calls it only when --shard is set.
export class TimeSequencer extends BaseSequencer {
  override async shard(
    specs: TestSpecification[],
  ): Promise<TestSpecification[]> {
    const { root, shard } = this.ctx.config;
    if (shard === undefined) {
      return specs;
    }
    const times = Schema.decodeUnknownSync(Schema.parseJson(TimesFile))(
      readFileSync(join(root, TIMES_FILE), "utf8"),
    );
    const key = (spec: TestSpecification) => relative(root, spec.moduleId);
    const mine = new Set(
      shardFiles(specs.map(key), times, shard.count)[shard.index - 1],
    );
    return specs.filter((spec) => mine.has(key(spec)));
  }
}
