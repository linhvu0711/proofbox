import { existsSync, globSync, realpathSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { buildCommit } from "./build-commit.ts";

// Bundles src/ into an output folder. Loading one bundle is about 4x faster
// than the ~1,300 files `effect` and its packages spread over (ADR 0017).

const repoRoot = fileURLToPath(new URL("../", import.meta.url));

export const buildBundle = async (outdir: string): Promise<void> => {
  // Every process proofbox spawns is its own entry, so entryPath() finds
  // <outdir>/<path>-main.js.
  const entryPoints = [
    "src/main.ts",
    ...globSync("src/**/*-main.ts", { cwd: repoRoot }),
  ];

  // `proofbox --version` names the commit (src/version.ts).
  const commit = buildCommit(repoRoot);
  const absOutdir = resolve(repoRoot, outdir);

  rmSync(absOutdir, { recursive: true, force: true });
  const result = await build({
    absWorkingDir: repoRoot,
    entryPoints,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    splitting: true,
    outdir: absOutdir,
    outbase: "src",
    entryNames: "[dir]/[name]",
    // Some dependencies are CommonJS and call `require` for Node built-ins,
    // which an ES module has no binding for.
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
    define:
      commit === undefined ? {} : { PROOFBOX_COMMIT: JSON.stringify(commit) },
    metafile: true,
  });

  const entryFile = Object.entries(result.metafile.outputs).find(
    ([, output]) => "src/entry.ts" in output.inputs,
  )?.[0];
  if (
    entryFile === undefined ||
    dirname(resolve(repoRoot, entryFile)) !== absOutdir
  ) {
    throw new Error(
      `src/entry.ts must build into a file directly in ${outdir}/: entryPath() and packagePath() resolve from it`,
    );
  }
};

if (
  process.argv[1] !== undefined &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  await buildBundle("dist");
}
