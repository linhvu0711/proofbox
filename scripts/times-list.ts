import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";

// How long each test file took on CI, in ms, keyed by its path from the
// repo root. scripts/test-times.ts writes it from a CI run's shard reports.
const TIMES_FILE = "test/times.json";

const TimesFile = Schema.Record({
  key: Schema.String,
  value: Schema.Number.pipe(Schema.int(), Schema.nonNegative()),
});

// A test file's key in the list: its path from the repo root. A path from any
// root works, as a CI runner's report gives one, and a key is its own key.
const timesKey = (path: string) => path.slice(path.lastIndexOf("/test/") + 1);

// Splits files into `count` shards of about equal time: longest first, each
// into the shard with the least time so far. A file the list lacks counts as
// the mean of the listed ones, so it still runs in exactly one shard. The
// order is fixed, so each CI job gets the same split on its own.
const shardFiles = (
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

// Writes the list under root, each file keyed by timesKey and sorted, and
// gives the path it wrote from root.
export const writeTimes = (
  root: string,
  times: Readonly<Record<string, number>>,
): string => {
  const sorted = Object.fromEntries(
    Object.entries(times)
      .map(([file, time]): [string, number] => [timesKey(file), time])
      .sort(([a], [b]) => a.localeCompare(b)),
  );
  const text = Schema.encodeSync(Schema.parseJson(TimesFile, { space: 2 }))(
    sorted,
  );
  const path = join(root, TIMES_FILE);
  writeFileSync(`${path}.tmp`, `${text}\n`);
  renameSync(`${path}.tmp`, path);
  return TIMES_FILE;
};

// The files of shard `index`, counted from 1, of `count`, split by the list
// under root. Each file comes back as given.
export const pickShard = (
  root: string,
  files: readonly string[],
  index: number,
  count: number,
): string[] => {
  const times = Schema.decodeUnknownSync(Schema.parseJson(TimesFile))(
    readFileSync(join(root, TIMES_FILE), "utf8"),
  );
  const byKey = new Map(files.map((file) => [timesKey(file), file]));
  const shard = shardFiles([...byKey.keys()], times, count)[index - 1] ?? [];
  return shard.flatMap((key) => {
    const file = byKey.get(key);
    return file === undefined ? [] : [file];
  });
};
