import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestProject } from "vitest/node";
import { buildBundle } from "../../scripts/build.ts";

declare module "vitest" {
  export interface ProvidedContext {
    readonly cliEntry: string;
  }
}

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

// Builds a per-run CLI bundle one level below the repo root so packagePath()
// in src/entry.ts finds images/ while dist/ stays untouched.
export default async function setupCliBundle(
  project: Pick<TestProject, "provide">,
): Promise<() => void> {
  const outdir = join(repoRoot, `.test-bundle-${randomUUID()}`);
  try {
    await buildBundle(outdir);
  } catch (error) {
    rmSync(outdir, { recursive: true, force: true });
    throw error;
  }
  project.provide("cliEntry", join(outdir, "main.js"));
  return () => {
    rmSync(outdir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  };
}
