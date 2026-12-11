import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { type CliEnv, runCli } from "./cli.ts";

// A browser page on a Mac that logs each input event it sees, the macOS
// match for xev: events.html in Chrome, events-server.py writing the log.

const DIR = "/tmp/proofbox-events";

export const PageEvent = Schema.Struct({
  type: Schema.String,
  x: Schema.optional(Schema.Number),
  y: Schema.optional(Schema.Number),
  button: Schema.optional(Schema.Number),
  key: Schema.optional(Schema.String),
  ctrl: Schema.optional(Schema.Boolean),
  meta: Schema.optional(Schema.Boolean),
  value: Schema.optional(Schema.String),
  dir: Schema.optional(Schema.String),
});
export type PageEvent = typeof PageEvent.Type;

const sendFile = (env: CliEnv, id: string, name: string) =>
  runCli(env, [
    "exec",
    id,
    "--",
    "sh",
    "-c",
    `mkdir -p ${DIR} && printf "%s" "$1" > ${DIR}/${name}`,
    "sh",
    readFileSync(join(import.meta.dirname, name), "utf8"),
  ]);

const readEvents = async (
  env: CliEnv,
  id: string,
): Promise<ReadonlyArray<PageEvent>> => {
  const result = await runCli(env, [
    "exec",
    id,
    "--",
    "sh",
    "-c",
    `cat ${DIR}/events.jsonl 2>/dev/null; true`,
  ]);
  return result.stdout
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => Schema.decodeUnknownSync(Schema.parseJson(PageEvent))(line));
};

// Marks the events log now; the function it gives reads only the events
// after the mark.
export const markEvents = async (
  env: CliEnv,
  id: string,
): Promise<() => Promise<ReadonlyArray<PageEvent>>> => {
  const seen = (await readEvents(env, id)).length;
  return async () => (await readEvents(env, id)).slice(seen);
};

// The modifiers the Mac thinks are held, as held-modifiers.swift prints
// them: "none" when no key is down.
export const readHeldModifiers = async (
  env: CliEnv,
  id: string,
): Promise<string> => {
  await sendFile(env, id, "held-modifiers.swift");
  const result = await runCli(env, [
    "exec",
    id,
    "--",
    "sh",
    "-c",
    `cd ${DIR} && swiftc -O held-modifiers.swift -o held-modifiers && ./held-modifiers`,
  ]);
  return result.stdout.trim();
};

export const openEventsPage = async (env: CliEnv, id: string) => {
  await sendFile(env, id, "events.html");
  await sendFile(env, id, "events-server.py");
  await runCli(env, [
    "exec",
    id,
    "--",
    "sh",
    "-c",
    `cd ${DIR}; nohup python3 events-server.py </dev/null >/dev/null 2>&1 &`,
  ]);
  await runCli(env, [
    "exec",
    id,
    "--",
    "open",
    "-na",
    "Google Chrome",
    "--args",
    "--kiosk",
    "--no-first-run",
    "--no-default-browser-check",
    "--use-mock-keychain",
    // No "Can't update Chrome" bubble over the page.
    "--simulate-outdated-no-au=Tue, 31 Dec 2099 23:59:59 GMT",
    "--user-data-dir=/tmp/proofbox-chrome",
    "http://127.0.0.1:8123/events.html",
  ]);
  const until = Date.now() + 60_000;
  while (Date.now() < until) {
    const events = await readEvents(env, id);
    if (events.some((event) => event.type === "ready")) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("the events page never became ready");
};
