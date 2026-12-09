import { execFile, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  type CliEnv,
  cleanupEnvs,
  makeEnv,
  makeGitFolder,
  runCli,
  trackTempDir,
} from "./support/cli.ts";
import {
  destroyHost,
  liveInstances,
  snapshotExpiry,
} from "./support/namespace-live.ts";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const waitUntil = async (
  check: () => Promise<boolean>,
  timeoutMs: number,
): Promise<boolean> => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) {
      return true;
    }
    await sleep(500);
  }
  return false;
};

// Sleep until `ms` after `start`, so a step lands on its mark even when the
// previous step ran long.
const sleepUntil = async (start: number, ms: number) => {
  const left = start + ms - Date.now();
  if (left > 0) {
    await sleep(left);
  }
};

const tempFile = (name: string, content: string, mode = 0o644) => {
  const dir = mkdtempSync(join(tmpdir(), "proofbox-file-"));
  trackTempDir(dir);
  const path = join(dir, name);
  writeFileSync(path, content);
  chmodSync(path, mode);
  return path;
};

const liveIds = async (): Promise<ReadonlyArray<string>> =>
  (await liveInstances()).map((entry) => entry.id);

describe("Namespace Provider", () => {
  const hosts: Array<{ env: CliEnv; id: string }> = [];

  afterEach(async () => {
    for (const { env, id } of hosts.splice(0)) {
      await runCli(env, ["delete", id]);
      await destroyHost(id.split(":").at(-2) ?? "", id.split(":").at(-1) ?? "");
    }
    cleanupEnvs();
  });

  const create = async (env: CliEnv, extra: ReadonlyArray<string> = []) => {
    const result = await runCli(env, [
      "create",
      "--os",
      "linux",
      "--provider",
      "namespace",
      ...extra,
    ]);
    const id = result.stdout.trim();
    if (/^ns:[a-z0-9]+:[a-z0-9]+$/.test(id)) {
      hosts.push({ env, id });
    }
    return result;
  };

  it("create prints an ns Sandbox id with the desktop up", async () => {
    // Given: a real Namespace account (PROOFBOX_NAMESPACE_TOKEN)
    const env = makeEnv({ docker: true, namespace: true });
    // When
    const created = await create(env);
    const id = created.stdout.trim();
    const dimensions = await runCli(env, [
      "exec",
      id,
      "--",
      "sh",
      "-c",
      "xdpyinfo | grep dimensions",
    ]);
    const chromium = await runCli(env, [
      "exec",
      id,
      "--",
      "chromium",
      "--version",
    ]);
    // Then
    expect(created.exitCode).toBe(0);
    expect(created.stdout).toMatch(/^ns:[a-z0-9]+:[a-z0-9]+\n$/);
    expect(dimensions.stdout).toContain("1440x900 pixels");
    expect(chromium.stdout).toMatch(/^Chromium \d+\./);
  });

  it("a second create reuses the Snapshot, keeps it 336h, skips the Setup script, and holds no Secret", async () => {
    // Given: a lockfile no earlier run had, so the Fingerprint is new
    const env = makeEnv({ docker: true, namespace: true });
    const folder = makeGitFolder({
      committed: {
        "a.txt": "a\n",
        "pnpm-lock.yaml": `lockfileVersion: '9.0'\n# run ${Date.now()}\n`,
      },
    });
    const script = tempFile("setup.sh", "#!/bin/sh\necho ran >> runs.txt\n");
    const envPath = tempFile("app.env", "API_TOKEN=tok-5f2a9c\n", 0o600);
    // When
    const first = await create(env, [
      "--work",
      folder,
      "--setup",
      script,
      "--secrets",
      envPath,
    ]);
    const fp = /Snapshot saved, Fingerprint ([0-9a-f]{12})/.exec(
      first.stderr,
    )?.[1];
    const started = Date.now();
    const second = await create(env, ["--work", folder, "--setup", script]);
    const ended = Date.now();
    const expiry = fp === undefined ? undefined : await snapshotExpiry(fp);
    const id = second.stdout.trim();
    const runs = await runCli(env, ["exec", id, "--", "cat", "runs.txt"]);
    const found = await runCli(env, [
      "exec",
      id,
      "--",
      "sh",
      "-c",
      "if grep -rqsF tok-5f2a9c / --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev; then echo found; else echo clean; fi",
    ]);
    // Then
    expect({
      saved: fp !== undefined,
      reused: second.stderr.includes(
        `proofbox: Snapshot reused, Fingerprint ${fp}\n`,
      ),
      setupRan: second.stderr.includes("proofbox: running Setup script"),
      runs: runs.stdout,
      found: found.stdout,
      expiryWarned: `${first.stderr}${second.stderr}`.includes(
        "could not set the Snapshot expiry",
      ),
      expirySet: expiry !== undefined,
      keptTwoWeeks:
        expiry !== undefined &&
        expiry.getTime() >= started + 336 * 3_600_000 - 60_000,
      notKeptLonger:
        expiry !== undefined &&
        expiry.getTime() <= ended + 336 * 3_600_000 + 60_000,
    }).toEqual({
      saved: true,
      reused: true,
      setupRan: false,
      runs: "ran\n",
      found: "clean\n",
      expiryWarned: false,
      expirySet: true,
      keptTwoWeeks: true,
      notKeptLonger: true,
    });
  });

  it("a Setup env PATH reaches exec on Namespace, also from a reused Snapshot", async () => {
    // Given: a lockfile no earlier run had, and a Setup script that puts
    // pnpm in /tmp/pb/bin and that folder on the Setup env PATH
    const env = makeEnv({ docker: true, namespace: true });
    const folder = makeGitFolder({
      committed: {
        "a.txt": "a\n",
        "pnpm-lock.yaml": `lockfileVersion: '9.0'\n# run ${Date.now()}\n`,
      },
    });
    const script = tempFile(
      "setup.sh",
      '#!/bin/sh\nset -eu\necho ran >> runs.txt\nmkdir -p /tmp/pb/bin\ncurl -fsSL https://github.com/pnpm/pnpm/releases/download/v10.18.0/pnpm-linuxstatic-x64 -o /tmp/pb/bin/pnpm\nchmod +x /tmp/pb/bin/pnpm\necho "PATH=/tmp/pb/bin:$PATH" >> "$PROOFBOX_ENV"\n',
    );
    // When
    const first = await create(env, ["--work", folder, "--setup", script]);
    const firstPnpm = await runCli(env, [
      "exec",
      first.stdout.trim(),
      "--",
      "pnpm",
      "-v",
    ]);
    const second = await create(env, ["--work", folder, "--setup", script]);
    const id = second.stdout.trim();
    const secondPnpm = await runCli(env, ["exec", id, "--", "pnpm", "-v"]);
    const runs = await runCli(env, ["exec", id, "--", "cat", "runs.txt"]);
    // Then
    expect({
      first: firstPnpm.stdout,
      reused: second.stderr.includes("proofbox: Snapshot reused"),
      setupRan: second.stderr.includes("proofbox: running Setup script"),
      second: secondPnpm.stdout,
      runs: runs.stdout,
    }).toEqual({
      first: "10.18.0\n",
      reused: true,
      setupRan: false,
      second: "10.18.0\n",
      runs: "ran\n",
    });
  });

  it("exec runs as the app user", async () => {
    // Given: a created ns: Sandbox
    const env = makeEnv({ docker: true, namespace: true });
    const created = await create(env);
    const id = created.stdout.trim();
    // When
    const whoami = await runCli(env, ["exec", id, "--", "id", "-un"]);
    // Then
    expect(whoami.stdout).toBe("app\n");
    expect(whoami.exitCode).toBe(0);
  });

  it("create on a real host passes both token checks", async () => {
    // Given: a real account
    const env = makeEnv({ docker: true, namespace: true });
    // When
    const created = await create(env);
    // Then
    expect(created.exitCode).toBe(0);
    expect(created.stderr).toContain(
      "proofbox: checking the Namespace token is out of reach\n",
    );
  });

  it("a warm exec takes under 2 s", async () => {
    // Given: a created ns: Sandbox whose Keeper already holds the link
    const env = makeEnv({ docker: true, namespace: true });
    const created = await create(env);
    const id = created.stdout.trim();
    const cold = await runCli(env, ["exec", id, "--", "true"]);
    // When
    const start = performance.now();
    const warm = await runCli(env, ["exec", id, "--", "true"]);
    const millis = performance.now() - start;
    // Then
    expect(cold.exitCode).toBe(0);
    expect(warm.exitCode).toBe(0);
    expect(millis).toBeLessThan(2000);
  });

  it("create with no --size makes a 4x8 host", async () => {
    // Given: a real account
    const env = makeEnv({ docker: true, namespace: true });
    // When
    const created = await create(env);
    const host = created.stdout.trim().split(":").at(-1) ?? "";
    // Then
    const entry = (await liveInstances()).find((item) => item.id === host);
    expect(entry?.shape?.virtualCpu).toBe(4);
    expect(entry?.shape?.memoryMegabytes).toBe(8192);
    expect(entry?.shape?.machineArch).toBe("amd64");
    expect(entry?.shape?.os).toBe("linux");
  });

  it("create --size 8x16 makes an 8x16 host", async () => {
    // Given: a real account
    const env = makeEnv({ docker: true, namespace: true });
    // When
    const created = await create(env, ["--size", "8x16"]);
    const host = created.stdout.trim().split(":").at(-1) ?? "";
    // Then
    const entry = (await liveInstances()).find((item) => item.id === host);
    expect(entry?.shape?.virtualCpu).toBe(8);
    expect(entry?.shape?.memoryMegabytes).toBe(16384);
  });

  it("a command killed for memory on 4x8 says Try --size 8x16", async () => {
    // Given: a 4x8 Sandbox (container limit 7 GB)
    const env = makeEnv({ docker: true, namespace: true });
    const created = await create(env);
    const id = created.stdout.trim();
    // When
    const result = await runCli(env, [
      "exec",
      id,
      "--",
      "sh",
      "-c",
      "head -c 8000m /dev/zero | tail",
    ]);
    // Then
    expect(result.exitCode).toBe(122);
    expect(
      result.stderr.endsWith(
        "Sandbox ran out of memory (4x8). Try --size 8x16.\n",
      ),
    ).toBe(true);
  });

  it("the host is deleted at its Deadline with no Caller alive", async () => {
    // Given: a created ns: Sandbox with a 2 m idle; its Keeper is then killed
    const env = makeEnv({ docker: true, namespace: true });
    const created = await create(env, ["--idle", "2m"]);
    const id = created.stdout.trim();
    const host = id.split(":").at(-1) ?? "";
    const start = Date.now();
    const pidPath = join(env.runtime, `ns-${id.slice("ns:".length)}.pid`);
    expect(await waitUntil(async () => existsSync(pidPath), 30_000)).toBe(true);
    const pid = Number(readFileSync(pidPath, "utf8").trim());
    process.kill(pid, "SIGKILL");
    // When: 100 s and 240 s after create returned
    // (the host duration is idle + 60 s, so 180 s here)
    await sleepUntil(start, 100_000);
    const at100 = await liveIds();
    await sleepUntil(start, 240_000);
    const at240 = await liveIds();
    // Then
    expect(at100).toContain(host);
    expect(at240).not.toContain(host);
  });

  it("execs push the host Deadline but never past the Max life", async () => {
    // Given: a created ns: Sandbox with 1 m idle and a 3 m max life
    // (the host starts with idle + 60 s = 120 s to live); Max life counts
    // from the create call, so the marks do too
    const env = makeEnv({ docker: true, namespace: true });
    const start = Date.now();
    const created = await create(env, ["--idle", "1m", "--max-life", "3m"]);
    const id = created.stdout.trim();
    const host = id.split(":").at(-1) ?? "";
    // When: an exec at each 30 s mark from the create call until 150 s, past
    // the first 120 s; a mark the create already passed runs at once
    let at150 = { exitCode: -1, stderr: "" };
    for (const mark of [30_000, 60_000, 90_000, 120_000, 150_000]) {
      await sleepUntil(start, mark);
      const result = await runCli(env, ["exec", id, "--", "true"]);
      expect(result.exitCode).toBe(0);
      at150 = result;
    }
    // Then: an exec after the max life names the Sandbox gone; exec says
    // gone only once Namespace answers NotFound, so the host gets 60 s to
    // be removed, as at its Deadline above
    await sleepUntil(start, 240_000);
    const late = await runCli(env, ["exec", id, "--", "true"]);
    expect(late.exitCode).toBe(125);
    expect(late.stderr).toBe(`Sandbox ${id} is gone\n`);
    await sleepUntil(start, 250_000);
    expect(await liveIds()).not.toContain(host);
    expect(at150.exitCode).toBe(0);
  });

  it("live prints a local address and a password that open the desktop", async () => {
    // Given: a created ns: Sandbox
    const env = makeEnv({ docker: true, namespace: true });
    const created = await create(env);
    const id = created.stdout.trim();
    // When: `live` as a child; read its first two stdout lines
    const child = spawn(process.execPath, ["src/main.ts", "live", id], {
      cwd: repoRoot,
      env: { ...process.env, ...env.env },
    });
    let port = 0;
    try {
      const lines = await new Promise<string[]>((resolve, reject) => {
        let text = "";
        child.stdout.on("data", (chunk: Buffer) => {
          text += chunk.toString("utf8");
          const found = text.split("\n").filter((line) => line !== "");
          if (found.length >= 2) {
            resolve(found.slice(0, 2));
          }
        });
        child.on("exit", (code) =>
          reject(new Error(`live exited ${code}: ${text}`)),
        );
      });
      // Then
      const [address, passwordLine] = lines as [string, string];
      expect(address).toMatch(/^127\.0\.0\.1:\d+$/);
      expect(passwordLine).toMatch(/^password [a-z0-9]{8}$/);
      port = Number(address.split(":")[1]);
      const greeting = await new Promise<Buffer>((resolve, reject) => {
        const socket = connect(port, "127.0.0.1");
        socket.once("data", (data) => {
          socket.destroy();
          resolve(data);
        });
        socket.once("error", reject);
      });
      expect(greeting.subarray(0, 12).toString("utf8")).toBe("RFB 003.008\n");
    } finally {
      child.kill("SIGINT");
    }
    // And after SIGINT the child exits and the address refuses a connection
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const closed = await new Promise<boolean>((resolve) => {
      const socket = connect(port, "127.0.0.1");
      socket.once("connect", () => {
        socket.destroy();
        resolve(false);
      });
      socket.once("error", () => resolve(true));
    });
    expect(closed).toBe(true);
  });

  it("the host has only a private address and no ingress", async () => {
    // Given: a created ns: Sandbox with `live` running
    const env = makeEnv({ docker: true, namespace: true });
    const created = await create(env);
    const id = created.stdout.trim();
    const host = id.split(":").at(-1) ?? "";
    const stem = id.slice("ns:".length);
    const child = spawn(process.execPath, ["src/main.ts", "live", id], {
      cwd: repoRoot,
      env: { ...process.env, ...env.env },
    });
    try {
      await new Promise<void>((resolve, reject) => {
        let text = "";
        child.stdout.on("data", (chunk: Buffer) => {
          text += chunk.toString("utf8");
          if (text.split("\n").filter((line) => line !== "").length >= 2) {
            resolve();
          }
        });
        child.on("exit", (code) =>
          reject(new Error(`live exited ${code}: ${text}`)),
        );
      });
      // When
      const entry = (await liveInstances()).find((item) => item.id === host);
      const ctl = join(env.runtime, `ns-${stem}.ctl`);
      const key = join(env.runtime, `ns-${stem}.sshkey`);
      expect(await waitUntil(async () => existsSync(ctl), 30_000)).toBe(true);
      const ip = await new Promise<string>((resolve, reject) => {
        execFile(
          "ssh",
          [
            "-S",
            ctl,
            "-i",
            key,
            "-o",
            "BatchMode=yes",
            "-o",
            "StrictHostKeyChecking=no",
            "-o",
            "UserKnownHostsFile=/dev/null",
            "root@127.0.0.1",
            "ip -4 -o addr show scope global",
          ],
          (error, stdout, stderr) =>
            error === null
              ? resolve(stdout)
              : reject(new Error(stderr || error.message)),
        );
      });
      // Then
      expect(entry === undefined || !("ingress" in entry)).toBe(true);
      const addresses = [...ip.matchAll(/inet (\d+\.\d+\.\d+\.\d+)\//g)].map(
        (match) => match[1] as string,
      );
      const isPrivate = (address: string) =>
        address.startsWith("10.") ||
        /^172\.(1[6-9]|2[0-9]|3[01])\./.test(address) ||
        address.startsWith("192.168.");
      expect(addresses.length).toBeGreaterThan(0);
      // eth0 sits in 10.0.0.0/30; docker0 adds 172.16.0.0/12 — all private,
      // nothing public (the point of the check).
      for (const address of addresses) {
        expect(isPrivate(address)).toBe(true);
      }
    } finally {
      child.kill("SIGINT");
    }
  });
});
