// Live Namespace calls and checks for the .namespace.test.ts suites:
// `liveInstances` lists every host the token can see across the known
// regions, `destroyHost` deletes one that may be gone already,
// `snapshotExpiry` reads when the Registry deletes a saved Snapshot, and
// the helpers below it delete a Sandbox, time execs, and run `live`.

import { type ChildProcess, spawn } from "node:child_process";
import { connect } from "node:net";
import { fileURLToPath } from "node:url";
import { timestampDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import {
  type ComputeClient,
  createComputeClient,
  createGlobalTransport,
  createRegionTransport,
  createRegistryClient,
} from "@namespacelabs/sdk/api";
import { fromBearerToken } from "@namespacelabs/sdk/auth";
import type { InstanceShape } from "@namespacelabs/sdk/proto/namespace/cloud/compute/v1beta/compute_pb";
import { expect } from "vitest";
import { KNOWN_REGIONS } from "../../src/namespace/regions.ts";
import { type CliEnv, cliEntry, type RunCliOptions, runCli } from "./cli.ts";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

export interface LiveInstance {
  readonly id: string;
  readonly region: string;
  readonly shape?: InstanceShape | undefined;
}

const liveToken = (): string => {
  const token = process.env.PROOFBOX_NAMESPACE_TOKEN;
  if (token === undefined) {
    throw new Error("PROOFBOX_NAMESPACE_TOKEN is not set");
  }
  return token;
};

const clientFor = (region: string): ComputeClient => {
  const token = liveToken();
  const baseUrl = (
    process.env.PROOFBOX_NAMESPACE_COMPUTE_URL ??
    "https://{region}.compute.namespaceapis.com"
  ).replaceAll("{region}", region);
  return createComputeClient({
    transport: createRegionTransport(region, {
      tokenSource: fromBearerToken(token),
      baseUrl,
    }),
  });
};

const listIn = async (region: string): Promise<Array<LiveInstance>> => {
  const client = clientFor(region);
  const found: Array<LiveInstance> = [];
  let cursor: Uint8Array = new Uint8Array();
  for (;;) {
    const page = await client.compute.listInstances({
      paginationCursor: cursor,
    });
    for (const instance of page.instances) {
      found.push({ id: instance.instanceId, region, shape: instance.shape });
    }
    if (page.paginationCursor.length === 0) {
      return found;
    }
    cursor = page.paginationCursor;
  }
};

export const liveInstances = async (): Promise<Array<LiveInstance>> => {
  const seen = new Map<string, LiveInstance>();
  for (const region of KNOWN_REGIONS) {
    for (const instance of await listIn(region)) {
      if (!seen.has(instance.id)) {
        seen.set(instance.id, instance);
      }
    }
  }
  return [...seen.values()];
};

export const destroyHost = async (
  region: string,
  id: string,
): Promise<void> => {
  try {
    await clientFor(region).compute.destroyInstance({ instanceId: id });
  } catch (error) {
    // A host already gone must not fail the cleanup; any other failure must.
    if (error instanceof ConnectError && error.code === Code.NotFound) {
      return;
    }
    throw error;
  }
};

// The Registry keeps a Snapshot under `proofbox-snapshot-linux`, tagged
// with its Fingerprint; undefined when the image has no expiry.
export const snapshotExpiry = async (
  fingerprint: string,
): Promise<Date | undefined> => {
  const token = liveToken();
  const client = createRegistryClient({
    tokenSource: fromBearerToken(token),
    transport: createGlobalTransport({
      tokenSource: fromBearerToken(token),
      baseUrl:
        process.env.PROOFBOX_NAMESPACE_REGISTRY_URL ??
        "https://global.namespaceapis.com",
    }),
  });
  const { image } = await client.registry.getImage({
    repository: "proofbox-snapshot-linux",
    reference: fingerprint,
  });
  return image?.expiresAt === undefined
    ? undefined
    : timestampDate(image.expiresAt);
};

// Deletes the Sandbox `id` through proofbox, then its host straight on
// Namespace, so a failed delete still leaves no paid host. An id that is
// not an ns: id, as after a failed create, is left alone.
export const deleteLiveSandbox = async (
  env: CliEnv,
  id: string,
): Promise<void> => {
  if (/^ns:[a-z0-9]+:[a-z0-9]+$/.test(id)) {
    await runCli(env, ["delete", id]);
    await destroyHost(id.split(":").at(-2) ?? "", id.split(":").at(-1) ?? "");
  }
};

// Runs `command` in the Sandbox and gives its result and how long the run
// took, in ms.
export const timedExec = async (
  env: CliEnv,
  id: string,
  command: ReadonlyArray<string>,
  options?: RunCliOptions,
) => {
  const start = performance.now();
  const result = await runCli(env, ["exec", id, "--", ...command], options);
  return { result, millis: performance.now() - start };
};

// Writes `bytes` random bytes as base64 to /tmp/big in the Sandbox, then
// checks that cat of it ends 25 times in a row, each run under 10 s with
// all `length` characters.
export const expectCatsUnder10s = async (
  env: CliEnv,
  id: string,
  size: {
    readonly bytes: number;
    readonly length: number;
    readonly timeout?: number;
  },
) => {
  const written = await runCli(env, [
    "exec",
    id,
    "--",
    "sh",
    "-c",
    `head -c ${size.bytes} /dev/urandom | base64 | tr -d '\\n' > /tmp/big`,
  ]);
  expect(written.exitCode, written.stderr).toBe(0);
  for (let n = 0; n < 25; n++) {
    const { result: found, millis } = await timedExec(
      env,
      id,
      ["cat", "/tmp/big"],
      {
        maxBuffer: 8 * 1024 * 1024,
        ...(size.timeout === undefined ? {} : { timeout: size.timeout }),
      },
    );
    expect(found.exitCode, found.stderr).toBe(0);
    expect(found.stdout.length).toBe(size.length);
    expect(millis).toBeLessThan(10000);
  }
};

// Checks that a 600 s exec with no output ends with exit 0 after 600 to
// 660 s.
export const expectQuietExec = async (env: CliEnv, id: string) => {
  const { result: found, millis } = await timedExec(env, id, ["sleep", "600"], {
    timeout: 700_000,
  });
  expect(found.exitCode).toBe(0);
  expect(millis).toBeGreaterThanOrEqual(600000);
  expect(millis).toBeLessThan(660000);
};

// Checks that an exec after a first one, whose Keeper holds the link,
// takes under 2 s.
export const expectWarmExec = async (env: CliEnv, id: string) => {
  const cold = await runCli(env, ["exec", id, "--", "true"]);
  const { result: warm, millis } = await timedExec(env, id, ["true"]);
  expect(cold.exitCode).toBe(0);
  expect(warm.exitCode).toBe(0);
  expect(millis).toBeLessThan(2000);
};

// Starts `proofbox live` on the Sandbox as a child. `lines` gives its first
// two stdout lines, the address and the password, and fails when it exits
// first.
export const startLive = (env: CliEnv, id: string) => {
  const child = spawn(process.execPath, [cliEntry(), "live", id], {
    cwd: repoRoot,
    env: { ...process.env, ...env.env },
  });
  const lines = new Promise<[string, string]>((resolve, reject) => {
    let text = "";
    child.stdout.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
      const [address, password] = text
        .split("\n")
        .filter((line) => line !== "");
      if (address !== undefined && password !== undefined) {
        resolve([address, password]);
      }
    });
    child.on("exit", (code) =>
      reject(new Error(`live exited ${code}: ${text}`)),
    );
  });
  return { child, lines };
};

// Waits for `child` to exit, then tells whether 127.0.0.1:`port` refuses a
// connection.
export const refusesAfterExit = async (
  child: ChildProcess,
  port: number,
): Promise<boolean> => {
  await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return new Promise<boolean>((resolve) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => resolve(true));
  });
};

// Whether an IPv4 address is in 10/8, 172.16/12, or 192.168/16.
export const isPrivateAddress = (address: string) =>
  address.startsWith("10.") ||
  /^172\.(1[6-9]|2[0-9]|3[01])\./.test(address) ||
  address.startsWith("192.168.");
