import type { TestSpecification } from "vitest/node";
import { BaseSequencer } from "vitest/node";
import { pickShard } from "./times-list.ts";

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
    const mine = new Set(
      pickShard(
        root,
        specs.map((spec) => spec.moduleId),
        shard.index,
        shard.count,
      ),
    );
    return specs.filter((spec) => mine.has(spec.moduleId));
  }
}
