This file is the Standard: the rules for how code is written in this repo. Read it before you write or review code. Rules a tool checks live in its config (`biome.json`, `tsconfig.json`, `commitlint.config.js`, `.github/workflows/ci.yml`), not here.
`(name)` after a rule names its source, listed in `docs/standards/sources.md`. `[tool, after #61]` means a tool will check the rule once ticket #61 turns its check on; until then, this line is the rule.
`Old way:` names a way that existing code still uses. Add no new use of it.

Effect examples and the full list of Effect mistakes, with paths into the library source, are in `docs/idioms/effect-*.md`. `/embed-source` owns those files, so they stay there. This file holds only the Effect rules this project settled. Words are in `CONTEXT.md`, and decisions are in `docs/adr/`.

## One way for each job

- Write a duration: a `Duration` value. Old way: duration strings such as `"100 millis"`, raw millisecond numbers (#313).
- Retry or repeat a step: `Effect.retry` or `Effect.repeat` with a `Schedule`.
- Put a time limit on a call: `Effect.timeout` on an Effect, `withAnswerLimit` on a Keeper exec stream.
- Show a duration as text: `formatSpan` for a flag value, `formatElapsed` for a time a person reads, tenths of a second in the Keeper log.
- Turn a failure into reason text: `platformReason` for a `FileSystem` failure, which gives the Node text alone; `jsonReason` for a `Schema.parseJson` failure; `causeText` for any other failure.
- Parse JSON in `src/`: `Schema.parseJson` with a schema, `Schema.Unknown` when a later step checks the value; `notJson` tells text that is not JSON from a value of the wrong shape.
- Check data that crosses an edge (JSON on disk, a Keeper frame, CLI input): a `Schema`; `Schema.is` where the code only branches.
- Handle one error type in a pipeline: `Effect.catchTag`. `Effect.catchIf` with `instanceof` only where the error type is open, with a comment that says so.
- Test an error's type in a yes or no check, such as the `while` of a retry: `instanceof`.
- Test a platform error's reason: `isSystemError` from `src/errors.ts`.
- Build a file path: `node:path`, with `path.posix` for a path on the Sandbox.
- Read the current time: `Clock.currentTimeMillis`.
- Write a date as epoch seconds: `deadlineSeconds` from `src/deadline.ts`.
- Cut text to a length: `Intl.Segmenter`.
- Read an env file: `parseEnvLines` from `src/env-file.ts` for a file a user wrote; `envBodyNames`, next to `envBody` there, for a file proofbox wrote.
- Split a stream into lines: `Stream.splitLines`.
- Read the exit code from a command's event stream: `collectEvents` in `src/command-events.ts`. Old way: own loops, `Chunk.findLast`, `.at(-1)`.
- Parse command-line arguments: `@effect/cli` for the proofbox CLI; `process.argv` in the `-main.ts` entries and the `exec` fast path in `src/main.ts`.
- Parse a whole-number argument: `Args.integer` when it is required; `Args.text` with the `Args.integer` Schema in `Args.mapEffect` when it is optional, so an unknown flag gets the unknown-argument error.
- Make a unique temp file suffix: `randomUUID`.
- Tell whether a process is still the one proofbox started: a pid file that holds the pid and the start time, checked with `stillRuns`. A test with no pid finds a process with `pgrep -f`.
- Make a test's temp folder: `scopedTempDir` in Effect tests, `trackTempDir` in plain tests, both from `test/support/cli.ts`. Not `FileSystem.makeTempDirectoryScoped`: it deletes once, and a Keeper log or Deadline push can land a file after the test. Old way: own `tempRoots` lists, `mkdtempSync` with no cleanup (#313, #314).
- Fake the Namespace API in tests: the HTTP fake in `test/support/fake-namespace-api.ts` for tests that run the CLI; `fakeNamespaceApi` in `test/support/namespace-api.ts` for Effect tests. Old way: a fake written in the test file (#306, #307).
- Speak to a Keeper in tests: the Keeper protocol's `sendRequest`, `sendInput`, `readExecEvents` and `readInfo` as the Caller, `sendEvent` and `sendFailure` as the Keeper. A test that sends a malformed line, or waits for the Keeper to close the socket, keeps its own socket code, with a comment that says why.
- Read captured output in tests: `Chunk.join`. Old way: own joins (#313).
- Give an Effect test its config: `Effect.withConfigProvider`. Old way: `Layer.setConfigProvider` (#313).
- Record the calls a test fake gets: a `Ref`. Old way: mutable arrays (#313).
- Turn bytes into text and back in tests: `TextEncoder` and `TextDecoder`, with `Buffer` only for base64. Old way: `Buffer` for text (#313).
- Time a command in the Docker and Namespace suites: `performance.now`. Old way: `Date.now` (#314).

## Names

- Files are `kebab-case`.
- Types, classes, and schemas are `PascalCase`. Functions and values are `camelCase`. Module-level constants can be `CONSTANT_CASE`. (ts-guidelines)
- Static layers on a service class are `PascalCase`: `Default`, `Test`, `Direct`.
- Service ids are `"proofbox/<ClassName>"`.
- Env vars that proofbox defines are `PROOFBOX_<NAME>`. A var that something else defines keeps its name: system and terminal vars (`HOME`, `TERM`, `FORCE_COLOR`, `NO_COLOR`) and tool switches (`EMBED_SOURCE_SKIP` from `/embed-source`).
- Swift types are `UpperCamelCase`. Swift functions, values, and enum cases are `lowerCamelCase`. (swift-api-guidelines)

## Structure

- A command's handler goes in `src/commands/<command>.ts`. Its args and options are in `src/cli.ts`. The Pixel actions click, hover, drag, scroll, key and type share one handler, `runPixelAction` in `src/pixel.ts`, which takes a tagged action.
  `src/main.ts` calls the `exec` handler without the parser, so a handler never imports `@effect/cli`.
- A subsystem with more than one file gets its own folder, like `src/keeper/` and `src/fake/`.
- The entry file of a process that proofbox spawns is `<name>-main.ts`. `pnpm build` bundles each one as its own entry, `dist/<path>-main.js`.
- A Provider's code loads only when a command asks for it: `src/provider-registry.ts` imports it inside the entry's `load`, never at the top.
- An expected-failure class whose message can reach the Caller is in `src/errors.ts`, even when one file raises it. Then one file holds every message a Caller can see. A class that its own file catches, and that never reaches the Caller, stays in that file.
  An example is `LinkDownError` in `src/namespace/ssh-link.ts`, which only tells the retry loop to try again.
- Relative imports end in `.ts`. (node-typescript)
  Node runs `src/` directly with type stripping, so a `.js` path fails at run time. The tests that start a file in `src/` catch it, for the files they load.
- Type-only imports use `import type`, or `type` inside the braces. (node-typescript)

## Errors

- An expected failure is a `Data.TaggedError` class in the `E` channel. (effect-errors)
- `Effect.die` is only for "cannot happen". (effect-unexpected-errors)
- Code never throws inside an effect. A call that can throw runs in `Effect.try` or `Effect.tryPromise`, with a `catch` that maps to a tagged error. (effect-creating)
  A throw becomes a defect, and `catchTag`, `catchAll`, and `Effect.option` do not see it.
- A Promise that can reject runs in `Effect.tryPromise`, never in `Effect.promise`. (effect-creating)
  `Effect.promise` turns a rejection into a defect.
- A step's error says only what failed. The command that ran the step adds what to do next by wrapping the error in `NextStepError` from `src/errors.ts`.

## Logging and output

- The look (✔/✘/! marks, color, a live line per step, dim next-step hints) shows only when stderr is a terminal (and TERM is not dumb) or FORCE_COLOR is set; NO_COLOR drops the color, not the marks. The Style service in src/style.ts decides it.
- stdout is never styled: no marks, no color, no live line.
- All output goes through the `CliOutput` service.
- stdout carries only the result: an id, a list, or `--json`. Progress and messages go to stderr.
  An agent reads stdout as data, so one stray line breaks it.
- The Keeper writes its log only through `writeKeeperLog` in `src/keeper/keeper-log.ts`: one line per request and one per reopened link, never argv past the program name, never stdin or output (ADR 0019). There is no log library.

## Tests

- Tests use Vitest and live in `test/<module>.test.ts`.
- Each user-visible behavior of a command has a test that runs the real CLI on the fake Provider through `test/support/cli.ts`.
  This tests from the outside, as the Caller uses proofbox (ADR 0002).
- A command that needs a desktop is tested on Docker, in `test/<module>.docker.test.ts`. On the fake Provider, which has no desktop, a test checks that proofbox refuses the command.
  A fake desktop would test a copy that can differ from the real one.
- Effect code with no CLI is tested with `it.effect` from `@effect/vitest`, never with `Effect.runPromise` inside a plain `it`. (effect-vitest)
- A test name says the behavior in plain words: `"exec passes stdout, stderr, and exit code unchanged"`.
- A test sets its config with `ConfigProvider`, with env vars on the child process, or with a dependency it passes in. It never changes `process.env`, not even `PATH`. (effect-config, vitest-vi)
  A change to `process.env` leaks into every other test in the same process.
- Test rule 1. **Worth a test.** A behavior gets a test only when it can break and the break costs something: money, access, saved data, data from outside, a race, or the code a bug fix changes. No test for what the type checker proves, simple code, fixed text, or wiring.
  Why: each test costs upkeep, so it must guard a real cost.
- Test rule 3. **Extend first.** Extend before you add: a new case is a row or a check in an existing test or table. A new test only when no case fits.
  Why: one place holds each behavior, and the suite grows by lines, not files.
- Test rule 4. **Bug first.** A logic, data, or protocol bug gets a failing test first, then the fix. A purely visual bug (spacing, color, alignment) gets before and after screenshots and no test.
  Why: a test of a visual detail breaks at each restyle and catches nothing.
- Test rule 5. **Real signal.** A test waits on the real signal: an event, a promise, a queue item. It uses a fake clock for time and dates. No sleeps, polling loops, retries, or longer timeouts. A skipped test carries an issue number and a reason.
  Why: a wait on time passes on a fast machine and fails on a busy one.
- The Docker and Namespace suites measure real machines on purpose, so a test there may check times. A fixed wait is allowed there only where real time must pass on a real machine, with a comment that names the work.
- Each suite sets one `testTimeout` in its Vitest config, as a guard against a hang, with a comment that says so. A test sets its own limit only in the Docker and Namespace suites, where real time must pass, with a comment that names the work.
- A test in the default suite (`pnpm test`) never checks how long a command took: machine load changes the time, not the code. To prove a command fails at once, count what it ran, such as the `ssh` calls a fake binary logs.
- Test rule 6. **Own data.** Each test makes its own data and removes it at the end. No test shares a variable or a file with another. Side effects stay in a temp folder or a test database.
  Why: shared data makes tests pass alone and fail together.
- In `*.namespace.test.ts`, a describe may share one paid host, made in `beforeAll` and deleted in `afterAll`, with a comment that gives the cost. The tests share only the host: no test depends on what another left on it, or on the order they run in.
- Test rule 7. **Result, not steps.** A test checks the result, not the steps.
  Why: a refactor that keeps the behavior must not break it.
- Test rule 8. **Can fail.** A test must be able to fail: one small code edit turns it red.
  Why: a test that stays green on broken code proves nothing.
- Test rule 9. **Fakes at the edges.** Fakes only at the edges: an outside service, the clock, randomness. The project's own modules stay real, and so does its own database when it has a test database.
  Why: a fake of your own code tests the fake.
- Test rule 10. **Lock tests.** A refactor adds a lock test only for a behavior these rules say gets a test, and only when no test covers it.
  Why: no test is written only to be deleted.
- Test rule 11. **Review asks.** A review asks for a missing test only when the test would catch a real bug in a behavior these rules say gets a test, never one check per constant, label, or switch case.
  Why: a review that asks for more brings back the tests these rules leave out.

## Commits

- Branches are `type/slug`, for example `feat/6-cli-core`. This holds for bots too: a Devin handoff names the branch.
- One PR is one reviewable change.

## Deps

- `pnpm` is the only package manager.
- pnpm is on a major version that still gets security fixes. (pnpm-security)
- A dependency's install script runs only when `allowBuilds` lists it. (pnpm-supply-chain)
  An install script runs code from the package on the machine that installs it.
- Every version is pinned exact.
- After a bump of `effect`, run `/embed-source update effect`.
- Import from the installed package, never from `repos/`.
- A GitHub Action is pinned by its full commit SHA, with the version in a comment: `uses: actions/checkout@<sha> # v7`. (gh-actions-hardening)
  A tag can be moved to new code. A SHA cannot.
- Each workflow sets `permissions: contents: read`. A job that needs more asks for it in its own `permissions`. (gh-actions-hardening)

## Config and secrets

- Settings come from `Config`, never from `process.env` in `src/`. (biome-no-process-env)
- In `src/` and Effect tests, a secret is read with `Config.redacted`. Plain tests and their helpers read `process.env`. (effect-config)
- A secret proofbox holds never goes to stdout, stderr, or a file in the Work folder. The token that `auth token` was asked to make is its result, and goes to stdout. (owasp-secrets)
  A Sandbox runs user code, and ADR 0009 shows what a leaked token can do.
- No `.env` file and no secret goes into git.
- proofbox's own config lives in `~/.config/proofbox/`, never in a checked repo (ADR 0007).

## API shape

- `exec` passes the exit code of the Sandbox command through unchanged.
- A proofbox failure exits `125`, with one plain line on stderr for each thing that failed. (node-process)
  Node keeps 1, 3 to 14, and codes above 128 for its own failures, so 125 does not clash.
- A command that runs out of memory exits `122`, with a message that names the Sandbox size and the next size up.
  At the largest size, the message says that it is the largest. With no size limit, it says the host has no free memory left.
- An error message says what went wrong and what to do next, for example `Sandbox ran out of memory (4x8). Try --size 8x16.`
- Every command, argument, and option has a description in `src/cli.ts`: a short phrase in lower case, Glossary terms with a capital letter, and for a value the format, the default (or `required`), and an example, as on `--idle`. `test/help-text.test.ts` fails on one with none.

## Formatting

- Files are UTF-8 with LF line ends and a final newline.

## Stack-specific

### TypeScript and Node

- Node is 24.12 or newer. (node-typescript)
  proofbox runs `.ts` files directly, and type stripping is stable from Node 24.12.
- No `enum` and no `namespace`. (node-typescript)
- A caught value is `unknown`, and code narrows it before it reads it. (ts-tsconfig)
- `as` is used only after a check proves the type, as after a regex match. (ts-handbook)
- `as` can bridge a wrong type in a library, with a comment on that line that names the gap.
- `as unknown` is always allowed, as in `JSON.parse(text) as unknown`.
  It widens the type, so it cannot hide a wrong type.
- Fields and service shapes are `readonly`.

### Effect

- A top-level function or a service method that returns an effect is `Effect.fn("<Service or module>.<function>")`, for example `Effect.fn("KeeperClient.start")`. This holds for a plain function body too, not only a generator. (effect-fn)
  It gives each call a trace span and a stack trace that points to where the function is defined.
- A small helper inside one function body can stay a plain function.
  It runs inside the span of the function around it, so its own span adds nothing.
- An effect written once, inside other code, is `Effect.gen`. (effect-gen)
- A combinator gets a lambda, never a bare function name: `Effect.map((value) => Option.some(value))`, not `Effect.map(Option.some)`. (effect-guidelines)
  A bare name can lose generic types and makes stack traces less clear.
- Code tells one failure from another by its type, never by `===` against a saved error.
  Inside a span, as in an `Effect.fn`, `Effect.fail` hands on a Proxy of the error, so `===` is false.
- A service with code is `Effect.Service<Self>()("proofbox/Name", …)`. A service that is a plain value is a `Context.Tag`. (effect-services)
- The type of data that crosses an edge comes from its `Schema`, never from a second `interface`. (effect-schema)
- A count or a duration in a schema is `Schema.Number.pipe(Schema.int(), Schema.positive())`, or `Schema.nonNegative()` when zero is valid.

### Effect platform

- In `src/` and Effect tests (`it.effect`, `it.scoped`, `it.live`), a child process runs through `Command` from `@effect/platform`. (platform-command)
- In `src/`, `node:child_process` is only for a job `Command` cannot do, such as a detached spawn, with a comment that says why.
- A non-zero exit of a child process is a value from `Command.exitCode`, not an error. (platform-command)
- In `src/` and Effect tests, file access goes through `FileSystem` from `@effect/platform`.
  Its failures come as a `SystemError` with a `reason`, so no code reads raw Node error codes such as `ENOENT`.
- In `src/`, `node:fs` is only for a job `FileSystem` cannot do, such as `lstat` or a Node stream that a Node API needs, with a comment that says why.
- Plain tests, their helpers, and `scripts/` use `node:fs` and `node:child_process`.
  Plain code runs no effect, so an Effect call there needs a runtime around each read.
- A platform error is told apart by its `reason`, never by its message. (platform-error)
- `NodeContext.layer` is provided only in the entry file of a process: `src/main.ts` and each `-main.ts` file. (platform-node-context)

### Namespace API

- A Namespace API call goes through an `@namespacelabs/sdk` client inside `Effect.tryPromise`, with `namespaceError` from `src/namespace/namespace-request.ts` as its catch, over the transport from `limitedTransport`, which gives the call its time limit. (connect-errors, connect-timeouts)

### Shell scripts

- A shell script starts with `set -eu`. A bash script also sets `-o pipefail`. (bash-set)
  `-e` stops at a failed command, `-u` stops at an unset variable, and `pipefail` stops at a failed command inside a pipe.
- A script that must keep going after an error leaves out `-e` and says why in a comment, as `scripts/sync-repos.sh` does.
- Shell scripts pass ShellCheck.

### Linux image

- The base image in `images/linux/Dockerfile` is pinned by digest: `FROM <image>:<tag>@sha256:<digest>`. (docker-best-practices)
  The base image version is a hash of the files in `images/linux/`, so only a pinned `FROM` makes a new Debian a new version.
- User code runs as `app`. Only `init.sh` runs as root, to set up the Sandbox and watch the Deadline. (docker-best-practices)

## Not covered

- HTTP API shape: proofbox has no HTTP API. Its API is the CLI, under "API shape".
- Log library: none. The Keeper log is one hand-written file (see Logging and output).
- `.dockerignore`: the build folder holds only the files the image needs, so there is nothing to keep out.
- Swift formatter: there is one Swift file, and CI has no Swift toolchain.
