import { mkdtempSync, readdirSync, readFileSync, watch } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { onTestFinished } from "vitest";
import { trackTempDir } from "./cli.ts";

// Waits until the entries of folder `dir` meet `holds`, as a new Sandbox
// folder or one a watcher deleted. It watches before it looks, so an entry
// made between the two is not missed.
export const folderHolds = (
  dir: string,
  holds: (names: ReadonlyArray<string>) => boolean,
): Promise<void> =>
  new Promise((resolve, reject) => {
    const watcher = watch(dir);
    const check = () => {
      if (holds(readdirSync(dir))) {
        watcher.close();
        resolve();
      }
    };
    watcher.on("change", check);
    watcher.on("error", (error) => {
      watcher.close();
      reject(error);
    });
    check();
  });

const textOf = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

// Waits until the text of file `path` meets `holds`; the text is undefined
// while the file is missing. Node's watch, not FileSystem.watch: that one
// gives no signal once it watches, so a write between its start and the
// first look could be missed, and the wait would hang.
export const untilFile = Effect.fn("wait.untilFile")(
  (path: string, holds: (text: string | undefined) => boolean) =>
    Effect.async<void>((resume) => {
      const watcher = watch(dirname(path));
      const check = () => {
        if (holds(textOf(path))) {
          watcher.close();
          resume(Effect.void);
        }
      };
      watcher.on("change", check);
      check();
      return Effect.sync(() => watcher.close());
    }),
);

export interface KeeperWatch {
  // NODE_OPTIONS and the socket, for runCli's `set`.
  readonly env: Readonly<Record<string, string>>;
  // The pid of the next Keeper that starts.
  readonly started: () => Promise<number>;
  // Resolves when the Keeper with this pid has ended, by exit or by kill.
  readonly ended: (pid: number) => Promise<void>;
}

interface Watched {
  readonly ended: Promise<void>;
  readonly end: () => void;
}

// Hears each Keeper a test's CLI starts: the preload in keeper-watch.ts
// makes the Keeper connect here and send its pid, and the OS closes that
// connection when the Keeper dies. A wait on the Keeper's own socket would
// not do: its server waits for every client before it closes.
export const watchKeepers = async (): Promise<KeeperWatch> => {
  // macOS caps a socket path at 103 characters; its per-user tmpdir is
  // too long for that.
  const dir = mkdtempSync(
    join(process.platform === "darwin" ? "/tmp" : tmpdir(), "proofbox-watch-"),
  );
  trackTempDir(dir);
  const socket = join(dir, "keepers.sock");
  const watched = new Map<number, Watched>();
  const of = (pid: number): Watched => {
    const known = watched.get(pid);
    if (known !== undefined) return known;
    let end!: () => void;
    const ended = new Promise<void>((done) => {
      end = done;
    });
    const made = { ended, end };
    watched.set(pid, made);
    return made;
  };
  const arrived: Array<number> = [];
  const waiting: Array<(pid: number) => void> = [];
  const clients = new Set<Socket>();
  const server = createServer((client) => {
    clients.add(client);
    let text = "";
    let pid: number | undefined;
    client.setEncoding("utf8");
    client.on("data", (chunk: string) => {
      text += chunk;
      const line = text.indexOf("\n");
      if (pid !== undefined || line < 0) return;
      pid = Number(text.slice(0, line));
      of(pid);
      const next = waiting.shift();
      if (next === undefined) arrived.push(pid);
      else next(pid);
    });
    client.on("close", () => {
      clients.delete(client);
      if (pid !== undefined) of(pid).end();
    });
  });
  await new Promise<void>((done) => server.listen(socket, done));
  onTestFinished(
    () =>
      new Promise<void>((done) => {
        for (const client of clients) client.destroy();
        server.close(() => done());
      }),
  );
  return {
    env: {
      NODE_OPTIONS: `--import=${new URL("./keeper-watch.ts", import.meta.url).href}`,
      PROOFBOX_TEST_KEEPER_WATCH: socket,
    },
    started: () => {
      const pid = arrived.shift();
      return pid === undefined
        ? new Promise((done) => waiting.push(done))
        : Promise.resolve(pid);
    },
    ended: (pid) => of(pid).ended,
  };
};
