import { Args, CliConfig, Command, HelpDoc, Options } from "@effect/cli";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { type Descriptor, makeCommand, spanText } from "../src/cli.ts";
import { cleanupEnvs, makeEnv, runCli } from "./support/cli.ts";

const shortList = `USAGE

$ proofbox <command>

DESCRIPTION

rent a disposable Sandbox, drive its screen, and bring back a Proof video

COMMANDS

  create      create a Sandbox and print its Sandbox id
  exec        run a command in a Sandbox and pass its exit code through
  screenshot  save a PNG of the Sandbox screen
  click       click or double click at a spot on the Sandbox screen
  hover       move the pointer to a spot on the Sandbox screen and leave it there
  type        type text on the Sandbox screen
  key         press keys on the Sandbox screen
  scroll      scroll at a spot on the Sandbox screen
  drag        drag from one spot on the Sandbox screen to another
  list        list your Sandboxes
  delete      delete a Sandbox
  upload      send the Work folder to a Sandbox again; only changed and new files go
  live        print the address and password of a Sandbox's Live view
  record      start and stop a Recording of the Sandbox screen
    start     start a Recording of the Sandbox screen
    stop      end the Recording and download its Proof video, or discard it
  mark        set a Step mark, or a Wait mark with --wait, during a Recording
  update      install the newest proofbox from GitHub, or the commit --commit names
  auth        log in to Providers and manage their logins
    login     log in to a Provider
    status    show each Provider's login
    logout    delete this machine's Sandboxes on a Provider, then remove its login
    token     make a token for CI from the browser login and print it once

Run proofbox <command> --help for its options. proofbox --version prints the version.
`;

const blocks = (doc: HelpDoc.HelpDoc): ReadonlyArray<HelpDoc.HelpDoc> =>
  doc._tag === "Sequence" ? [...blocks(doc.left), ...blocks(doc.right)] : [doc];

const undescribed = <Name extends string, R, E, A>(
  root: Command.Command<Name, R, E, A>,
): string[] => {
  const missing: string[] = [];
  const visit = (
    d: Descriptor,
    parents: ReadonlyArray<string>,
  ): ReadonlyArray<string> => {
    switch (d._tag) {
      case "Map":
        return visit(d.command, parents);
      case "Subcommands": {
        const path = visit(d.parent, parents);
        for (const child of d.children) visit(child, path);
        return path;
      }
      case "Standard": {
        const path = [...parents, d.name];
        const help = blocks(
          Command.getHelp(
            Command.fromDescriptor(d),
            CliConfig.make({ showBuiltIns: false }),
          ),
        );
        if (
          !help.some(
            (block) =>
              block._tag === "Header" &&
              spanText(block.value) === "DESCRIPTION",
          )
        ) {
          missing.push(`${path.join(" ")} (command)`);
        }
        let section = "";
        for (const block of help) {
          if (block._tag === "Header") section = spanText(block.value);
          if (
            block._tag !== "DescriptionList" ||
            (section !== "ARGUMENTS" && section !== "OPTIONS")
          )
            continue;
          for (const [span, body] of block.definitions) {
            const paragraphs = blocks(body)
              .filter(HelpDoc.isParagraph)
              .map((p) => spanText(p.value));
            if (
              !paragraphs
                .slice(1)
                .some(
                  (p) =>
                    p.trim().length > 0 &&
                    !["This setting ", "This option ", "This argument "].some(
                      (note) => p.startsWith(note),
                    ),
                )
            ) {
              const name = (
                spanText(span).match(/--?[\w-]+|<[^>]+>/)?.[0] ?? spanText(span)
              ).replace(/^-+/, "--");
              missing.push(`${path.join(" ")} ${name}`);
            }
          }
        }
        return path;
      }
    }
  };
  // @effect/cli types the descriptor as opaque, hiding nested commands (ADR 0028).
  visit(root.descriptor as Descriptor, []);
  return missing;
};

describe("Help text", () => {
  afterEach(cleanupEnvs);

  it("every command, argument, and option has a description", () => {
    // Given
    const root = makeCommand(["docker", "namespace", "fake"]);
    // When
    const missing = undescribed(root);
    // Then
    expect(missing).toEqual([]);
  });

  it("the description check names each place with no description", () => {
    // Given
    const demo = Command.make(
      "demo",
      { x: Args.text({ name: "x" }), y: Options.text("y") },
      () => Effect.void,
    );
    const root = Command.make("tool").pipe(Command.withSubcommands([demo]));
    // When
    const missing = undescribed(root);
    // Then
    expect(missing).toEqual([
      "tool (command)",
      "tool demo (command)",
      "tool demo <x>",
      "tool demo --y",
    ]);
  });

  // Help text a Caller acts on: the command list, how the Setup env
  // reaches exec, what logout deletes, that a token prints once, that a
  // video can be discarded, and the Provider and size a create gets.
  for (const { args, text, what } of [
    { what: "the command list for --help", args: ["--help"], text: shortList },
    { what: "the command list for -h", args: ["-h"], text: shortList },
    { what: "the command list with no arguments", args: [], text: shortList },
    {
      what: "how the Setup script reaches exec",
      args: ["create", "--help"],
      text: "PATH=/tmp/pb/bin:$PATH",
    },
    {
      what: "that logout deletes Sandboxes",
      args: ["auth"],
      text: "delete this machine's Sandboxes on a Provider, then remove its login",
    },
    {
      what: "that a token prints once",
      args: ["auth"],
      text: "make a token for CI from the browser login and print it once",
    },
    {
      what: "that record stop can discard the video",
      args: ["record"],
      text: "end the Recording and download its Proof video, or discard it",
    },
    {
      what: "the default Provider",
      args: ["create", "--help"],
      text: "; default from ~/.config/proofbox/config, else namespace",
    },
    {
      what: "the default Sandbox size",
      args: ["create", "--help"],
      text: "default 4x8 on Linux, 4x7 on macOS on namespace, no limit on docker",
    },
  ]) {
    it(`help names ${what}`, async () => {
      // Given
      const env = makeEnv();
      // When
      const result = await runCli(env, args);
      // Then
      expect(result.stdout).toContain(text);
    });
  }

  it("create --help names docker and namespace without the fake Provider", async () => {
    // Given
    const env = makeEnv();
    // When
    const result = await runCli(env, ["create", "--help"], {
      unset: ["PROOFBOX_FAKE_ROOT"],
    });
    // Then
    expect(result.stdout).toContain(
      "the Provider that makes the Sandbox, one of: docker, namespace;",
    );
    expect(result.stdout).not.toContain("fake");
  });

  it("with PROOFBOX_FAKE_ROOT set, --provider also names fake", async () => {
    // Given
    const env = makeEnv();
    // When
    const result = await runCli(env, ["create", "--help"]);
    // Then
    expect(result.stdout).toContain("one of: docker, namespace, fake;");
  });

  it("auth login, logout, and token list the Providers", async () => {
    // Given
    const env = makeEnv();
    // When
    const results = await Promise.all(
      ["login", "logout", "token"].map((sub) =>
        runCli(env, ["auth", sub, "--help"], { unset: ["PROOFBOX_FAKE_ROOT"] }),
      ),
    );
    // Then
    for (const result of results) {
      expect(result.stdout).toContain("one of: docker, namespace");
    }
  });

  it("help pages no longer list the built-in options", async () => {
    // Given
    const env = makeEnv();
    const builtIns = ["--completions", "--log-level", "--wizard"];
    const pages = [
      // The top list's last line names --help and --version on purpose.
      { args: ["--help"], hidden: builtIns },
      {
        args: ["create", "--help"],
        hidden: [...builtIns, "--version", "--help"],
      },
      { args: ["auth"], hidden: [...builtIns, "--version", "--help"] },
    ];
    // When
    const results = await Promise.all(
      pages.map(async ({ args, hidden }) => ({
        hidden,
        result: await runCli(env, args),
      })),
    );
    // Then
    for (const { hidden, result } of results) {
      for (const option of hidden) {
        expect(result.stdout).not.toContain(option);
      }
    }
  });

  it("proofbox --help shows the app description", async () => {
    // Given
    const env = makeEnv();
    // When
    const result = await runCli(env, ["--help"]);
    // Then
    expect(result.stdout).toContain(
      "rent a disposable Sandbox, drive its screen, and bring back a Proof video",
    );
  });

  it("the widest line of proofbox --help is 85 characters", async () => {
    // Given
    const env = makeEnv();
    // When
    const result = await runCli(env, ["--help"]);
    // Then
    expect(
      Math.max(...result.stdout.split("\n").map((line) => line.length)),
    ).toBe(85);
  });
});
