import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupEnvs,
  makeEnv,
  makeGitFolder,
  makeSandbox,
  runCli,
} from "./support/cli.ts";

describe("delete", () => {
  afterEach(cleanupEnvs);

  it("delete removes the Sandbox folder and this machine's copy of the hash list", async () => {
    // Given: a Sandbox made with a Work folder, so the copy is there
    const env = makeEnv();
    const id = await makeSandbox(env, "fake", [
      "--work",
      makeGitFolder({ committed: { "a.txt": "a\n" } }),
    ]);
    const name = id.slice("fake:".length);
    const copy = join(env.runtime, `fake-${name}.work-hashes.json`);
    expect(existsSync(copy)).toBe(true);
    // When
    const result = await runCli(env, ["delete", id]);
    // Then
    expect(result.stderr).toBe(`Deleted ${id}\n`);
    expect(result.stdout).toBe("");
    expect(result.exitCode).toBe(0);
    expect({
      folder: existsSync(join(env.root, name)),
      copy: existsSync(copy),
    }).toEqual({ folder: false, copy: false });
  });

  it("delete removes an Unfinished Sandbox", async () => {
    // Given: a Sandbox folder a create started and never finished
    const env = makeEnv();
    mkdirSync(join(env.root, "uuuuuu"));
    // When
    const result = await runCli(env, ["delete", "fake:uuuuuu"]);
    // Then
    expect({
      stdout: result.stdout,
      stderr: result.stderr,
      left: existsSync(join(env.root, "uuuuuu")),
      exitCode: result.exitCode,
    }).toEqual({
      stdout: "",
      stderr: "Deleted fake:uuuuuu\n",
      left: false,
      exitCode: 0,
    });
  });

  it("delete of a missing Sandbox is a quiet no-op", async () => {
    // Given
    const env = makeEnv();
    // When
    const result = await runCli(env, ["delete", "fake:qqqqqq"]);
    // Then
    expect(result.stderr).toBe("Sandbox fake:qqqqqq is already gone\n");
    expect(result.stdout).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("a second delete says already gone and exits 0", async () => {
    // Given: a created id, deleted once
    const env = makeEnv();
    const id = await makeSandbox(env, "fake");
    await runCli(env, ["delete", id]);
    // When
    const result = await runCli(env, ["delete", id]);
    // Then
    expect(result.stderr).toBe(`Sandbox ${id} is already gone\n`);
    expect(result.stdout).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("exec after delete says the Sandbox is gone", async () => {
    // Given: a created id, then deleted
    const env = makeEnv();
    const id = await makeSandbox(env, "fake");
    await runCli(env, ["delete", id]);
    // When
    const result = await runCli(env, ["exec", id, "--", "true"]);
    // Then
    expect(result.stderr).toBe(
      `Sandbox ${id} is gone. Make a new one: proofbox create\n`,
    );
    expect(result.exitCode).toBe(125);
  });

  it("with FORCE_COLOR=1 exec after delete prints ✘ and the message", async () => {
    const env = makeEnv();
    const id = await makeSandbox(env, "fake");
    await runCli(env, ["delete", id]);
    const result = await runCli(env, ["exec", id, "--", "true"], {
      set: { FORCE_COLOR: "1" },
    });
    expect(result.stderr).toBe(
      `\u001b[31m✘\u001b[0m Sandbox ${id} is gone. Make a new one: proofbox create\n`,
    );
    expect(result.exitCode).toBe(125);
  });
});
