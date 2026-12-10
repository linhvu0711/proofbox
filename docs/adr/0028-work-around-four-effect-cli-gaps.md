# proofbox works around four @effect/cli gaps

proofbox parses its command line with `@effect/cli` 0.77.2, the newest release. In four places it works around the library by hand:

- `@effect/cli` reads `--help` anywhere in argv, even after `--`, so `src/main.ts` runs `exec` itself when its argv holds `--`.
- It has no hook for the top help page or the `--version` line, so `src/main.ts` prints both.
- It hands an unknown flag to an optional argument, so `scroll` reads its `[steps]` as text and builds the library's own `Received unknown argument` line.
- It types the command tree as opaque, so the command list in `src/cli.ts` and `test/help-text.test.ts` cast it to proofbox's `Descriptor` type to walk nested commands.

Each place links here. When a release fixes a gap, drop its workaround and its line here.
